const express = require('express');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const app = express();
app.use(express.json({ limit: '200mb' }));
app.use(express.static(__dirname));

const GEMINI_KEY = 'AIzaSyAZM8NVOTPHMPZw5-dP_fJPF2gvC9YAfhA';
const FAL_KEY    = 'acf37ea4-3f6f-4e31-82e0-15f023e21930:79d04873abd6fffaa871ae23f6b1a587';
const PORT = 3100;
const jobs = {};

// ── 스타일 정의 ──────────────────────────────────────────────────────────────
const STYLES = {
  webtoon: {
    name: '웹툰',
    prompt: 'Korean webtoon style, clean bold line art, vibrant saturated colors, manhwa illustration, digital art, high quality',
  },
  anime: {
    name: '애니메이션',
    prompt: 'anime illustration style, Japanese animation art, detailed artwork, vibrant colors, high quality anime',
  },
  realistic: {
    name: '실사풍',
    prompt: 'photorealistic digital art, hyperrealistic, cinematic lighting, highly detailed, 8k quality',
  },
  minimal: {
    name: '미니멀',
    prompt: 'minimal flat design illustration, simple geometric shapes, pastel colors, clean modern vector art',
  },
  '3d': {
    name: '3D 렌더',
    prompt: '3D rendered illustration, cinema 4D style, soft lighting, clean materials, professional 3D art',
  },
  watercolor: {
    name: '수채화',
    prompt: 'beautiful watercolor illustration, soft flowing colors, artistic brush strokes, hand-painted style',
  },
};

// ── Gemini 텍스트 ─────────────────────────────────────────────────────────────
async function geminiText(prompt, model = 'gemini-2.5-pro') {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.7 },
      }),
    }
  );
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
}

// ── Gemini 이미지 생성 ────────────────────────────────────────────────────────
const IMAGE_MODEL = 'gemini-3.1-flash-image-preview';

async function geminiImage(prompt, refBase64 = null, refMime = 'image/png') {
  const parts = [];
  if (refBase64) {
    parts.push({ inlineData: { mimeType: refMime, data: refBase64 } });
  }
  parts.push({ text: prompt });
  const generationConfig = { responseModalities: ['IMAGE', 'TEXT'] };
  const body = JSON.stringify({ contents: [{ parts }], generationConfig });

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${IMAGE_MODEL}:generateContent?key=${GEMINI_KEY}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }
      );
      const data = await res.json();
      if (data.error) {
        console.warn(`[geminiImage] ${IMAGE_MODEL} attempt ${attempt} API error:`, data.error.message);
        continue;
      }
      const imgPart = (data.candidates?.[0]?.content?.parts ?? []).find(p => p.inlineData);
      if (imgPart) {
        if (attempt > 1) console.log(`[geminiImage] 성공: ${IMAGE_MODEL} attempt ${attempt}`);
        return { data: imgPart.inlineData.data, mimeType: imgPart.inlineData.mimeType };
      }
      const txt = (data.candidates?.[0]?.content?.parts ?? []).find(p => p.text)?.text ?? '';
      console.warn(`[geminiImage] ${IMAGE_MODEL} attempt ${attempt}: 이미지 없음, 텍스트="${txt.slice(0, 120)}"`);
    } catch (e) {
      console.warn(`[geminiImage] ${IMAGE_MODEL} attempt ${attempt} 예외:`, e.message);
    }
  }
  throw new Error('이미지 생성 실패 (모든 모델/재시도 실패)');
}

// ── ElevenLabs TTS ────────────────────────────────────────────────────────────
async function elevenlabsTTS(text, voiceId, outPath, falKey, speed = 1.1) {
  const input = { text, speed };
  if (voiceId) input.voice = voiceId;

  const res = await fetch('https://fal.run/fal-ai/elevenlabs/tts/turbo-v2.5', {
    method: 'POST',
    headers: { Authorization: `Key ${falKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`TTS 오류: ${err.slice(0, 200)}`);
  }
  const data = await res.json();
  const audioUrl = data.audio?.url || data.url;
  if (!audioUrl) throw new Error('TTS URL 없음');

  const audioRes = await fetch(audioUrl);
  const buf = await audioRes.arrayBuffer();
  fs.writeFileSync(outPath, Buffer.from(buf));
}

// ── Whisper 자막 타이밍 ──────────────────────────────────────────────────────
async function whisperTranscribe(audioPath) {
  return new Promise(resolve => {
    const py = `
import sys, json, whisper
model = whisper.load_model("base")
result = model.transcribe(sys.argv[1], language="ko", word_timestamps=True)
words = []
for seg in result.get("segments", []):
    for w in seg.get("words", []):
        words.append({"word": w["word"].strip(), "sf": round(w["start"] * 30), "ef": round(w["end"] * 30)})
print(json.dumps({"words": words}))
`;
    const tmp = `/tmp/wsp_${Date.now()}.py`;
    fs.writeFileSync(tmp, py);
    const proc = spawn('python3', [tmp, audioPath]);
    let out = '';
    proc.stdout.on('data', d => (out += d.toString()));
    proc.on('close', () => {
      try { fs.unlinkSync(tmp); } catch {}
      try { resolve(JSON.parse(out.trim())); } catch { resolve({ words: [] }); }
    });
  });
}

// ── 오디오 길이 (초) ──────────────────────────────────────────────────────────
async function getAudioDuration(audioPath) {
  return new Promise(resolve => {
    const proc = spawn('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', audioPath]);
    let out = '';
    proc.stdout.on('data', d => (out += d.toString()));
    proc.on('close', () => {
      try { resolve(parseFloat(JSON.parse(out).format.duration) || 3); }
      catch { resolve(3); }
    });
  });
}

// ── 포맷별 해상도 ────────────────────────────────────────────────────────────
const FORMATS = {
  landscape: { w: 1920, h: 1080, label: '16:9', aspectRatio: '16:9', aspectPrompt: '16:9 landscape, wide horizontal composition' },
  portrait:  { w: 1080, h: 1920, label: '9:16', aspectRatio: '9:16', aspectPrompt: '9:16 portrait, vertical composition, mobile-friendly' },
};

// ── 이미지 → 포맷 해상도로 크롭/리사이즈 ─────────────────────────────────────
// scale up to cover target size, then center-crop to exact dimensions
async function fitImageToFormat(imgPath, w, h) {
  const tmpPath = imgPath + '_fit.png';
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y', '-i', imgPath,
      '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`,
      tmpPath,
    ]);
    let errOut = '';
    proc.stderr.on('data', d => (errOut += d.toString()));
    proc.on('close', code => {
      if (code === 0) {
        fs.renameSync(tmpPath, imgPath);
        resolve();
      } else {
        // 실패해도 원본 유지 (소프트 폴백)
        try { fs.unlinkSync(tmpPath); } catch {}
        console.warn('[fitImage] 크롭 실패, 원본 사용:', errOut.slice(-200));
        resolve();
      }
    });
  });
}

// ── FFmpeg: 씬 클립 생성 ──────────────────────────────────────────────────────
async function createSceneClip(imgPath, audioPath, outPath, duration, format = 'landscape') {
  const { w, h } = FORMATS[format] ?? FORMATS.landscape;
  return new Promise((resolve, reject) => {
    const scaleFilter = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
    const args = [
      '-y',
      '-loop', '1', '-i', imgPath,
      '-i', audioPath,
      '-vf', scaleFilter,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage',
      '-c:a', 'aac', '-b:a', '128k',
      '-t', String(duration + 0.1),
      '-r', '30',
      outPath,
    ];
    const proc = spawn('ffmpeg', args);
    let errOut = '';
    proc.stderr.on('data', d => (errOut += d.toString()));
    proc.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`클립 생성 실패: ${errOut.slice(-300)}`));
    });
  });
}

// ── FFmpeg: 클립 합치기 ───────────────────────────────────────────────────────
async function concatClips(clipPaths, outPath) {
  const listFile = outPath.replace('.mp4', '_list.txt');
  fs.writeFileSync(listFile, clipPaths.map(p => `file '${p}'`).join('\n'));
  return new Promise((resolve, reject) => {
    const args = ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', outPath];
    const proc = spawn('ffmpeg', args);
    let errOut = '';
    proc.stderr.on('data', d => (errOut += d.toString()));
    proc.on('close', code => {
      try { fs.unlinkSync(listFile); } catch {}
      if (code === 0) resolve();
      else reject(new Error(`클립 합치기 실패: ${errOut.slice(-300)}`));
    });
  });
}

// ── Python PIL로 자막 번인 ────────────────────────────────────────────────────
// FFmpeg 빌드에 libass/libfreetype 없는 경우 Pillow로 자막 이미지를 씬 이미지에 직접 합성
async function burnSubtitles(inputPath, segs, outPath, format = 'landscape') {
  if (!segs.length) {
    // 자막 없으면 그냥 복사
    return new Promise((resolve, reject) => {
      const proc = spawn('ffmpeg', ['-y', '-i', inputPath, '-c', 'copy', outPath]);
      proc.on('close', code => code === 0 ? resolve() : reject(new Error('복사 실패')));
    });
  }

  // Python 스크립트: 비디오 → 프레임 별 자막 합성 → 비디오
  const subsJson = `/tmp/subs_${Date.now()}.json`;
  const isPortrait = format === 'portrait';
  fs.writeFileSync(subsJson, JSON.stringify({ segs, isPortrait }));

  const pyScript = `
import sys, json, subprocess, os, tempfile
from PIL import Image, ImageDraw, ImageFont

input_path  = sys.argv[1]
subs_path   = sys.argv[2]
output_path = sys.argv[3]

with open(subs_path) as f:
    payload = json.load(f)
segs = payload['segs']
is_portrait = payload.get('isPortrait', False)

font_candidates = [
    '/System/Library/Fonts/AppleSDGothicNeo.ttc',
    '/Library/Fonts/NanumGothic.ttf',
    '/System/Library/Fonts/Helvetica.ttc',
]
font_path = next((p for p in font_candidates if os.path.exists(p)), None)

# --- 비디오 메타 정보 ---
import json as pyjson
probe = subprocess.run(
    ['ffprobe', '-v', 'quiet', '-print_format', 'json', '-show_streams', input_path],
    capture_output=True, text=True)
info = pyjson.loads(probe.stdout)
vstream = next(s for s in info['streams'] if s['codec_type'] == 'video')
width  = int(vstream['width'])
height = int(vstream['height'])
fps_str = vstream.get('r_frame_rate', '30/1')
fps_num, fps_den = map(int, fps_str.split('/'))
fps = fps_num / fps_den

# --- 자막 lookup: frame_num → text ---
sub_map = {}
for seg in segs:
    for f in range(int(seg['from']), int(seg['to']) + 1):
        sub_map[f] = seg['text']

# --- 프레임 추출 디렉터리 ---
tmpdir = tempfile.mkdtemp()

# ffmpeg로 프레임 추출
subprocess.run([
    'ffmpeg', '-y', '-i', input_path,
    '-q:v', '1', '-f', 'image2', f'{tmpdir}/frame_%06d.png'
], check=True, capture_output=True)

frames = sorted(os.listdir(tmpdir))

# 자막 스타일 (세로 영상은 폰트 크게)
FONT_SIZE    = 52 if is_portrait else 44
MARGIN_BOT   = 120 if is_portrait else 80
OUTLINE      = 3
LINE_SPACING = 8
MAX_TEXT_W   = int(width * 0.85)

try:
    font = ImageFont.truetype(font_path, FONT_SIZE) if font_path else ImageFont.load_default()
except:
    font = ImageFont.load_default()

# --- 텍스트 래핑: MAX_TEXT_W 초과 시 줄바꿈 ---
_m_img  = Image.new('RGB', (1, 1))
_m_draw = ImageDraw.Draw(_m_img)

def wrap_text(text, font, max_w):
    words = text.split()
    lines, cur = [], []
    for word in words:
        test = ' '.join(cur + [word])
        b = _m_draw.textbbox((0, 0), test, font=font)
        if b[2] - b[0] <= max_w:
            cur.append(word)
        else:
            if cur:
                lines.append(' '.join(cur))
                cur = [word]
            else:
                lines.append(word)
    if cur:
        lines.append(' '.join(cur))
    return lines if lines else [text]

for i, fname in enumerate(frames):
    frame_num = i  # 0-indexed
    text = sub_map.get(frame_num)
    if not text:
        continue

    fpath = os.path.join(tmpdir, fname)
    img = Image.open(fpath).convert('RGBA')
    draw = ImageDraw.Draw(img)

    lines = wrap_text(text, font, MAX_TEXT_W)
    line_bboxes  = [draw.textbbox((0, 0), ln, font=font) for ln in lines]
    line_heights = [b[3] - b[1] for b in line_bboxes]
    total_h = sum(line_heights) + LINE_SPACING * (len(lines) - 1)

    y_start = height - MARGIN_BOT - total_h
    for j, (ln, lb, lh) in enumerate(zip(lines, line_bboxes, line_heights)):
        lw = lb[2] - lb[0]
        x  = (width - lw) // 2
        y  = y_start + sum(line_heights[:j]) + LINE_SPACING * j
        # 외곽선
        for dx in range(-OUTLINE, OUTLINE + 1):
            for dy in range(-OUTLINE, OUTLINE + 1):
                if dx != 0 or dy != 0:
                    draw.text((x + dx, y + dy), ln, font=font, fill=(0, 0, 0, 230))
        # 본문
        draw.text((x, y), ln, font=font, fill=(255, 255, 255, 255))

    img = img.convert('RGB')
    img.save(fpath, 'PNG')

# 프레임 → 비디오 (오디오 포함)
subprocess.run([
    'ffmpeg', '-y',
    '-framerate', str(fps),
    '-i', f'{tmpdir}/frame_%06d.png',
    '-i', input_path,
    '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20',
    '-c:a', 'aac', '-b:a', '128k',
    '-shortest',
    output_path
], check=True, capture_output=True)

# 정리
import shutil
shutil.rmtree(tmpdir, ignore_errors=True)
os.unlink(subs_path)
print('done')
`;

  const pyFile = `/tmp/burn_subs_${Date.now()}.py`;
  fs.writeFileSync(pyFile, pyScript);

  return new Promise((resolve, reject) => {
    const proc = spawn('python3', [pyFile, inputPath, subsJson, outPath]);
    let errOut = '';
    proc.stderr.on('data', d => (errOut += d.toString()));
    proc.stdout.on('data', d => console.log('[subtitle]', d.toString().trim()));
    proc.on('close', code => {
      try { fs.unlinkSync(pyFile); } catch {}
      if (code === 0) resolve();
      else reject(new Error(`자막 합성 실패: ${errOut.slice(-500)}`));
    });
  });
}

// ── SRT 시간 변환 (하위 호환) ─────────────────────────────────────────────────
function framesToSRTTime(frames) {
  const ms = Math.round(frames * 1000 / 30);
  const h  = Math.floor(ms / 3600000);
  const m  = Math.floor((ms % 3600000) / 60000);
  const s  = Math.floor((ms % 60000) / 1000);
  const f  = ms % 1000;
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')},${String(f).padStart(3,'0')}`;
}

function buildSRT(segs) {
  return segs.map((seg, i) =>
    `${i + 1}\n${framesToSRTTime(seg.from)} --> ${framesToSRTTime(seg.to)}\n${seg.text}`
  ).join('\n\n');
}

// ── 씬 분할 프롬프트 ──────────────────────────────────────────────────────────
function buildSplitPrompt(script, characterNames) {
  const hasChars = characterNames && characterNames.length > 0;
  const charRule = hasChars
    ? `- characters: 이 씬에 등장하는 캐릭터 이름 배열. 가능한 캐릭터: ${JSON.stringify(characterNames)}
  - 캐릭터가 직접 행동하거나, 감정을 표현하거나, 대화하는 씬에 해당 캐릭터를 포함
  - 풍경, 배경, 사물, 도표 등 캐릭터 없이 표현하는 것이 적합한 씬은 빈 배열 []
  - 대화 씬에서는 해당 대화에 참여하는 캐릭터만 포함
  - 판단 기준: 나레이션 내용상 해당 캐릭터의 존재가 꼭 필요한지를 기준으로 결정`
    : `- showCharacter: 이 씬에 캐릭터(사람)가 등장해야 하는지 판단
  - true: 캐릭터가 직접 행동하거나, 감정을 표현하거나, 대화하는 씬
  - false: 풍경, 배경, 사물, 도표, 지도, 음식, 건물 외관, 자연환경, 추상적 개념 등 캐릭터 없이 시각적으로 표현하는 것이 더 적합한 씬
  - 판단 기준: 나레이션 내용상 사람의 존재가 꼭 필요한지를 기준으로 결정`;

  const charJson = hasChars
    ? `"characters": ["${characterNames[0]}"]`
    : `"showCharacter": true`;

  return `아래 대본을 영상 씬 단위로 분할하세요.

대본:
${script}

규칙:
- 각 씬: 10~20초 분량 나레이션
- 씬당 하나의 이미지로 표현 가능한 단위
- imagePrompt는 반드시 영어로, 시각적으로 묘사
- 나레이션은 원본 그대로
${charRule}

JSON만 응답:
{
  "scenes": [
    {
      "narration": "한국어 나레이션",
      "imagePrompt": "English visual description for image generation",
      ${charJson}
    }
  ]
}`;
}

// ── API: 캐릭터 생성 ──────────────────────────────────────────────────────────
app.post('/api/generate-character', async (req, res) => {
  try {
    const { description = '', style, stylePrompt: clientStylePrompt } = req.body;
    const stylePrompt = clientStylePrompt || STYLES[style]?.prompt || STYLES.webtoon.prompt;

    const prompt = `Create a master character reference sheet. This is a fixed identity model used for consistent character reproduction across all future scenes.

Character: ${description || 'Friendly Korean narrator, professional, approachable'}
Style: ${stylePrompt}

Character Sheet Rules (strictly follow all):
- Full body visible from head to toe
- Neutral standing pose, arms relaxed at sides
- Strict front-facing view, no angle or perspective distortion
- White or very light neutral background
- No dramatic lighting, no shadows, no atmosphere effects
- No background elements or props
- Sharp and detailed face structure, hairstyle, and outfit
- This character must be reproducible with exact same face, proportions, and outfit in any future scene generation
- Include multiple views of the character in a single image: strict front view, back view, left side view, right side view, and a close-up of the face. All views must be clearly separated and fully visible within the same canvas.
- Do not include any text, letters, words, numbers, captions, watermarks, or typography in the image`;

    const img = await geminiImage(prompt);
    res.json({ success: true, data: img.data, mimeType: img.mimeType });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── API: 스타일 미리보기 이미지 생성 ──────────────────────────────────────────
app.post('/api/generate-style-preview', async (req, res) => {
  try {
    const { stylePrompt } = req.body;
    if (!stylePrompt) return res.status(400).json({ success: false, error: 'stylePrompt 필요' });

    const prompt = `A beautiful sample scene showcasing this art style: ${stylePrompt}. Show a scenic landscape with a small figure in the distance. 16:9 composition. Do not include any text, letters, words, numbers, captions, watermarks, or typography in the image.`;
    const img = await geminiImage(prompt);
    res.json({ success: true, data: img.data, mimeType: img.mimeType });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── API: 대본 자동 생성 ──────────────────────────────────────────────────────
app.post('/api/generate-script', async (req, res) => {
  try {
    const { topic, length = 'medium', format = 'landscape', scriptStylePrompt = '' } = req.body;
    if (!topic || !topic.trim()) {
      return res.status(400).json({ success: false, error: '주제 또는 키워드를 입력하세요' });
    }

    const lengthGuide = {
      micro:  { label: '초짧은', duration: '30초~1분', chars: '80~180자', scenes: '1~3개' },
      short:  { label: '짧은', duration: '1~2분', chars: '300~500자', scenes: '3~5개' },
      medium: { label: '보통', duration: '3~5분', chars: '800~1200자', scenes: '6~10개' },
      long:   { label: '긴',   duration: '7~10분', chars: '1500~2500자', scenes: '10~15개' },
    };
    const guide = lengthGuide[length] || lengthGuide.medium;

    const formatGuide = format === 'portrait'
      ? '이 대본은 YouTube Shorts/릴스 (세로 영상)용입니다. 짧고 임팩트 있는 문장을 사용하세요.'
      : '이 대본은 일반 YouTube 영상 (가로 영상)용입니다.';

    const prompt = `당신은 한국어 YouTube 영상 전문 작가입니다.
아래 주제/키워드를 바탕으로 유튜브 영상 나레이션 대본을 작성하세요.

주제/키워드: ${topic.trim()}

작성 조건:
- 영상 길이: ${guide.label} (${guide.duration} 분량)
- 글자 수: 약 ${guide.chars}
- 씬 수: 약 ${guide.scenes}
- ${formatGuide}
- 자연스러운 한국어 구어체 나레이션
- 시청자의 흥미를 끄는 도입부 (후킹)
- 명확한 정보 전달과 스토리텔링
- 적절한 전환과 마무리
- 문단 사이에 빈 줄을 넣어 씬 전환을 자연스럽게 구분
${scriptStylePrompt ? `\n작성 톤/스타일 지침:\n- ${scriptStylePrompt}` : ''}
대본만 출력하세요. 제목, 설명, 메타 정보 등은 포함하지 마세요.
나레이터가 직접 읽을 대본 텍스트만 작성하세요.`;

    const script = await geminiText(prompt);
    res.json({ success: true, script: script.trim() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── API: 대본 → 캐릭터 설명 추천 ────────────────────────────────────────────
app.post('/api/suggest-character', async (req, res) => {
  try {
    const { script } = req.body;
    if (!script) return res.status(400).json({ success: false, error: '대본 필요' });

    const prompt = `아래 유튜브 영상 대본을 분석해서, 이 영상에 등장할 나레이터 캐릭터의 외모를 묘사해주세요.

대본:
${script.slice(0, 1500)}

중요 규칙:
- 대본의 주제, 분위기, 말투를 꼼꼼히 분석할 것
- 예: 재밌는 동물 영상 → 밝고 유쾌한 동물 유튜버 느낌
- 예: 금융/투자 → 전문가다운 깔끔한 정장 차림
- 예: 요리 → 앞치마를 두른 따뜻한 느낌
- 예: 게임 → 헤드셋 쓴 젊은 게이머
- 대본의 말투(반말/존댓말, 유머/진지)도 캐릭터 분위기에 반영
- 한국어로 간결하게 40자 이내
- 성별, 나이대, 외모/복장 특징, 분위기를 포함
- 묘사 한 줄만 출력, 다른 설명이나 부연 없이

예시 출력: "20대 여성, 밝은 머리, 고양이 프린트 후드, 유쾌한 집사 분위기"`;

    // gemini-2.5-flash는 thinking 모델이라 parts[0]이 thinking일 수 있음
    // 직접 호출하여 마지막 text part를 가져옴
    const apiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.7 },
        }),
      }
    );
    const apiData = await apiRes.json();
    if (apiData.error) throw new Error(apiData.error.message);
    const parts = apiData.candidates?.[0]?.content?.parts ?? [];
    const textParts = parts.filter(p => p.text && !p.thought);
    const result = textParts.length > 0 ? textParts[textParts.length - 1].text : '';
    const desc = result.trim().replace(/^["']|["']$/g, '');
    console.log('[suggest-character] 대본 앞부분:', req.body.script.slice(0, 60));
    console.log('[suggest-character] parts 수:', parts.length, '→ 결과:', desc);
    res.json({ success: true, description: desc });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── API: 대본 → 멀티 캐릭터 추천 ──────────────────────────────────────────────
app.post('/api/suggest-characters', async (req, res) => {
  try {
    const { script } = req.body;
    if (!script) return res.status(400).json({ success: false, error: '대본 필요' });

    const prompt = `아래 유튜브 영상 대본을 분석해서, 이 영상에 등장할 캐릭터들을 식별하고 외모를 묘사해주세요.

대본:
${script.slice(0, 2000)}

중요 규칙:
- 대본의 주제, 분위기, 말투를 꼼꼼히 분석할 것
- 대본에서 주요 인물(나레이터 포함)을 식별하고, 각각 이름을 부여
- 나레이터만 있는 대본이면 나레이터 1명만 반환
- 대화 형식이면 각 화자를 별도 캐릭터로
- 최소 1명, 최대 4명
- 각 캐릭터마다: 이름(한국어, 짧고 기억하기 쉬운), 외모 묘사(한국어 40자 이내, 성별/나이/외모/복장/분위기 포함)
- JSON만 출력, 다른 설명이나 부연 없이

JSON 형식:
{
  "characters": [
    { "name": "민수", "description": "20대 남성, 짧은 머리, 캐주얼한 후드, 유쾌한 분위기" },
    { "name": "지은", "description": "20대 여성, 긴 머리, 깔끔한 셔츠, 차분하고 지적인 분위기" }
  ]
}`;

    const apiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.7 },
        }),
      }
    );
    const apiData = await apiRes.json();
    if (apiData.error) throw new Error(apiData.error.message);
    const parts = apiData.candidates?.[0]?.content?.parts ?? [];
    const textParts = parts.filter(p => p.text && !p.thought);
    const rawText = textParts.length > 0 ? textParts[textParts.length - 1].text : '';
    const m = rawText.match(/```json\s*([\s\S]*?)```/) || rawText.match(/(\{[\s\S]*\})/);
    const parsed = JSON.parse(m ? m[1] : rawText);
    const characters = (parsed.characters || []).slice(0, 4).map(c => ({
      name: c.name || '캐릭터',
      description: (c.description || '').replace(/^["']|["']$/g, ''),
    }));
    console.log('[suggest-characters] 결과:', characters.length, '명');
    res.json({ success: true, characters });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── API: 씬 분할 ──────────────────────────────────────────────────────────────
app.post('/api/split-scenes', async (req, res) => {
  try {
    const { script, model = 'gemini-2.5-pro', characterNames } = req.body;
    if (!script) return res.status(400).json({ success: false, error: '대본을 입력하세요' });

    const raw = await geminiText(buildSplitPrompt(script, characterNames), model);
    const m = raw.match(/```json\s*([\s\S]*?)```/) || raw.match(/(\{[\s\S]*\})/);
    const parsed = JSON.parse(m ? m[1] : raw);
    res.json({ success: true, scenes: parsed.scenes });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── API: 씬별 이미지 미리 생성 ─────────────────────────────────────────────
app.post('/api/generate-scene-image', async (req, res) => {
  try {
    const {
      imagePrompt, stylePrompt, format = 'landscape',
      // 레거시 단일 캐릭터
      characterData = null, characterMime = 'image/png', showCharacter = true,
      // 멀티 캐릭터
      sceneCharacters = null,
    } = req.body;
    if (!imagePrompt) return res.status(400).json({ success: false, error: 'imagePrompt 필요' });

    const fmt = FORMATS[format] ?? FORMATS.landscape;
    let refBase64 = null, refMime = 'image/png', charInstr = '';

    if (sceneCharacters && sceneCharacters.length > 0) {
      // 멀티 캐릭터 모드: 첫 번째 캐릭터 이미지를 reference로
      const primary = sceneCharacters.find(c => c.data) || null;
      if (primary) {
        refBase64 = primary.data;
        refMime = primary.mime || 'image/png';
      }
      const charDescs = sceneCharacters.map(c => {
        const hasImg = !!c.data;
        return `${c.name}: ${c.description}${hasImg ? ' (reference image provided - maintain identical appearance)' : ''}`;
      }).join('; ');
      charInstr = ` Characters in this scene: ${charDescs}. Each character must be clearly distinguishable with their described appearance. Strictly maintain facial structure, hairstyle, proportions, and outfit for characters with reference images.`;
    } else if (sceneCharacters && sceneCharacters.length === 0) {
      // 빈 배열 = 캐릭터 없음
      charInstr = ' No character or person appears in this scene. Focus entirely on the environment, objects, or abstract visuals.';
    } else {
      // 레거시 단일 캐릭터 모드
      const useChar = !!characterData && showCharacter !== false;
      if (useChar) {
        refBase64 = characterData;
        refMime = characterMime;
        charInstr = ` The reference character appears in this scene. Strictly maintain identical facial structure, facial features, hairstyle, proportions, and identity as shown in the reference image. Keep outfit details exactly the same unless the scene explicitly requires otherwise. Pose, body angle, camera framing, and lighting may vary freely based on the scene context. The character must remain clearly recognizable as the same person from the reference.`;
      } else if (characterData && showCharacter === false) {
        charInstr = ` No character or person appears in this scene. Focus entirely on the environment, objects, or abstract visuals. However, maintain the same cultural context, color palette, lighting mood, and visual atmosphere as shown in the reference image. The visual world must feel consistent and belong to the same narrative.`;
      }
    }

    const prompt = `${imagePrompt}. Art style: ${stylePrompt}. ${fmt.aspectPrompt}.${charInstr} Do not include any text, letters, words, numbers, captions, watermarks, or typography in the image.`;
    const img = await geminiImage(prompt, refBase64, refMime);
    res.json({ success: true, imageData: img.data, imageMime: img.mimeType });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── API: 씬별 나레이션 미리 생성 ───────────────────────────────────────────
app.post('/api/generate-scene-audio', async (req, res) => {
  try {
    const { narration, voiceId = 'm3gJBS8OofDJfycyA2Ip', speed = 1.1, falKey } = req.body;
    if (!narration) return res.status(400).json({ success: false, error: 'narration 필요' });

    const usedFalKey = falKey || FAL_KEY;
    const tmpPath = `/tmp/tts_preview_${Date.now()}.mp3`;
    await elevenlabsTTS(narration, voiceId, tmpPath, usedFalKey, speed);
    const audioBuffer = fs.readFileSync(tmpPath);
    const audioData = audioBuffer.toString('base64');
    try { fs.unlinkSync(tmpPath); } catch {}

    res.json({ success: true, audioData, audioMime: 'audio/mpeg' });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── API: 영상 생성 (전체 파이프라인) ─────────────────────────────────────────
app.post('/api/create-video', async (req, res) => {
  const jobId = String(Date.now());
  jobs[jobId] = { status: 'running', step: '시작 중...', progress: 0, error: null, outputFile: null };
  res.json({ success: true, jobId });

  const {
    scenes,
    style,
    stylePrompt: clientStylePrompt,
    format        = 'landscape',
    characterData = null,
    characterMime = 'image/png',
    characters    = [],   // 멀티 캐릭터 배열
    voiceId       = 'm3gJBS8OofDJfycyA2Ip',
    speed         = 1.1,
    falKey,
  } = req.body;

  const usedFalKey  = falKey || FAL_KEY;
  const stylePrompt = clientStylePrompt || STYLES[style]?.prompt || STYLES.webtoon.prompt;
  const fmt         = FORMATS[format] ?? FORMATS.landscape;
  const jobDir = `/tmp/yt-auto-${jobId}`;
  fs.mkdirSync(jobDir, { recursive: true });

  const setStep = (progress, step) => {
    jobs[jobId] = { ...jobs[jobId], progress, step };
    console.log(`[${jobId}] ${progress}% ${step}`);
  };

  const PUNCT_RE = /[,，.。!?！？]$/;

  try {
    const total = scenes.length;
    const clipPaths = [];
    const subtitleSegments = [];
    let frameOffset = 0;

    // ── 씬별 처리 ────────────────────────────────────────────────────────────
    for (let i = 0; i < total; i++) {
      const scene = scenes[i];
      const pad   = String(i).padStart(2, '0');
      const base  = Math.round((i / total) * 70);

      // 1+2. 이미지 생성 & TTS 생성 (병렬)
      setStep(base, `🎨🎙 이미지 + 음성 생성 중... (${i + 1}/${total})`);

      // 멀티 캐릭터 로직
      let refBase64 = null, refMime = 'image/png', charInstr = '';
      const sceneCharIds = scene.characterIds || [];
      if (characters.length > 0 && sceneCharIds.length > 0) {
        const sceneChars = sceneCharIds.map(id => characters.find(c => c.id === id)).filter(Boolean);
        const primary = sceneChars.find(c => c.data) || null;
        if (primary) { refBase64 = primary.data; refMime = primary.mime || 'image/png'; }
        const charDescs = sceneChars.map(c => `${c.name}: ${c.description}${c.data ? ' (reference image provided - maintain identical appearance)' : ''}`).join('; ');
        charInstr = ` Characters in this scene: ${charDescs}. Each character must be clearly distinguishable. Strictly maintain appearance for characters with reference images.`;
      } else if (characters.length > 0 && sceneCharIds.length === 0) {
        charInstr = ' No character or person appears in this scene. Focus entirely on the environment, objects, or abstract visuals.';
      } else {
        // 레거시 단일 캐릭터
        const useChar = !!characterData && scene.showCharacter !== false;
        if (useChar) {
          refBase64 = characterData; refMime = characterMime;
          charInstr = ` The reference character appears in this scene. Strictly maintain identical facial structure, facial features, hairstyle, proportions, and identity as shown in the reference image. Keep outfit details exactly the same unless the scene explicitly requires otherwise. Pose, body angle, camera framing, and lighting may vary freely based on the scene context. The character must remain clearly recognizable as the same person from the reference.`;
        } else if (characterData && scene.showCharacter === false) {
          charInstr = ` No character or person appears in this scene. Focus entirely on the environment, objects, or abstract visuals. However, maintain the same cultural context, color palette, lighting mood, and visual atmosphere as shown in the reference image. The visual world must feel consistent and belong to the same narrative.`;
        }
      }

      const imgPrompt = `${scene.imagePrompt}. Art style: ${stylePrompt}. ${fmt.aspectPrompt}.${charInstr} Do not include any text, letters, words, numbers, captions, watermarks, or typography in the image.`;

      const imgPath = path.join(jobDir, `img_${pad}.png`);
      const audioPath = path.join(jobDir, `audio_${pad}.mp3`);

      const imgPromise = scene.previewImageData
        ? Promise.resolve({ data: scene.previewImageData, mimeType: scene.previewImageMime || 'image/png' })
        : geminiImage(imgPrompt, refBase64, refMime);
      const audioPromise = scene.previewAudioData
        ? (fs.writeFileSync(audioPath, Buffer.from(scene.previewAudioData, 'base64')), Promise.resolve())
        : elevenlabsTTS(scene.narration, voiceId, audioPath, usedFalKey, speed);
      if (scene.previewImageData) console.log(`[${jobId}] 씬 ${i + 1}: 미리 생성된 이미지 사용 (skip)`);
      if (scene.previewAudioData) console.log(`[${jobId}] 씬 ${i + 1}: 미리 생성된 오디오 사용 (skip)`);
      const [img] = await Promise.all([imgPromise, audioPromise]);
      fs.writeFileSync(imgPath, Buffer.from(img.data, 'base64'));
      // 생성된 이미지를 정확한 포맷 해상도로 크롭
      await fitImageToFormat(imgPath, fmt.w, fmt.h);

      // 3. 오디오 길이
      const duration = await getAudioDuration(audioPath);

      // 4. Whisper 타이밍
      setStep(base + 4, `📝 자막 타이밍 분석 중... (${i + 1}/${total})`);
      const wr = await whisperTranscribe(audioPath);
      const narWords = scene.narration.split(/\s+/).filter(Boolean);
      const wTimings = wr.words ?? [];

      if (wTimings.length > 0) {
        const totalW = wTimings.length;
        const wordTimed = narWords.map((word, idx) => {
          const ti = wTimings[Math.min(Math.round((idx / narWords.length) * totalW), totalW - 1)];
          return { word, sf: ti.sf, ef: ti.ef };
        });

        let buf = [], bufSf = null, bufEf = null;
        const flush = () => {
          if (!buf.length) return;
          subtitleSegments.push({ from: frameOffset + bufSf, to: frameOffset + bufEf, text: buf.join(' ') });
          buf = []; bufSf = null; bufEf = null;
        };
        wordTimed.forEach(({ word, sf, ef }) => {
          buf.push(word);
          if (bufSf === null) bufSf = sf;
          bufEf = ef;
          if (PUNCT_RE.test(word)) flush();
        });
        flush();
      } else {
        const durFrames = Math.round(duration * 30);
        subtitleSegments.push({ from: frameOffset, to: frameOffset + durFrames, text: scene.narration });
      }

      frameOffset += Math.round(duration * 30);

      // 5. 씬 클립 생성
      setStep(base + 6, `🎬 클립 생성 중... (${i + 1}/${total})`);
      const clipPath = path.join(jobDir, `clip_${pad}.mp4`);
      await createSceneClip(imgPath, audioPath, clipPath, duration, format);
      clipPaths.push(clipPath);
    }

    // ── 클립 합치기 ──────────────────────────────────────────────────────────
    setStep(75, '🔗 클립 합치는 중...');
    const combinedPath = path.join(jobDir, 'combined.mp4');
    await concatClips(clipPaths, combinedPath);

    // ── 자막 번인 (Python PIL) ────────────────────────────────────────────────
    setStep(90, '✍️ 자막 합성 중...');
    const finalPath = path.join(jobDir, 'final.mp4');
    await burnSubtitles(combinedPath, subtitleSegments, finalPath, format);

    jobs[jobId] = { status: 'done', progress: 100, step: '✅ 완료!', outputFile: finalPath, error: null };
    console.log(`[${jobId}] 완료 → ${finalPath}`);

  } catch (e) {
    console.error(`[${jobId}] 오류:`, e.message);
    jobs[jobId] = { status: 'error', progress: 0, step: '오류 발생', error: e.message, outputFile: null };
  }
});

// ── API: 잡 상태 ──────────────────────────────────────────────────────────────
app.get('/api/job/:id', (req, res) => {
  const job = jobs[req.params.id];
  if (!job) return res.status(404).json({ status: 'not_found' });
  res.json(job);
});

// ── API: 다운로드 ─────────────────────────────────────────────────────────────
app.get('/api/download/:id', (req, res) => {
  const job = jobs[req.params.id];
  if (!job?.outputFile || !fs.existsSync(job.outputFile))
    return res.status(404).json({ error: '파일 없음' });
  res.download(job.outputFile, `youtube-auto-${req.params.id}.mp4`);
});

// ── 서버 시작 ────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅ YouTube Auto: http://localhost:${PORT}`);
});
