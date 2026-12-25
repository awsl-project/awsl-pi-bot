import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ImageLimits } from "@earendil-works/pi-durable/tools";
import { encode } from "fast-png";
import { GifReader } from "omggif";

const maxCanvasPixels = 2048 ** 2;
const maxDecodedPixels = 32 * 1024 ** 2;
const maxTiles = 6;

export function gifPreview(data: Buffer, limits: ImageLimits): (ImageContent | TextContent)[] {
  const gif = new GifReader(data);
  const { width, height } = gif;
  const count = gif.numFrames();
  if (!width || !height || !count || width * height > maxCanvasPixels || count > 1024)
    throw new Error("GIF dimensions or frame count out of range");

  let pixels = 0;
  let duration = 0;
  const ends = Array.from({ length: count }, (_, i) => {
    const f = gif.frameInfo(i);
    const bits = data[f.data_offset] ?? 0;
    if (!f.width || !f.height || f.x + f.width > width || f.y + f.height > height ||
        f.palette_offset === null || bits < 2 || bits > 8) throw new Error("Invalid GIF frame");
    pixels += f.disposal === 3 ? width * height : f.width * f.height;
    duration += f.delay || 1;
    return duration;
  });
  if (pixels > maxDecodedPixels) throw new Error("GIF decode budget exceeded");

  const frames = new Set<number>();
  const tiles = Math.min(count, maxTiles);
  let next = 0;
  for (let i = 0; i < tiles; i++) {
    const time = i * (duration - 1) / Math.max(1, tiles - 1);
    while (next < count - tiles + i && ends[next]! <= time) next++;
    frames.add(next++);
  }
  const columns = Math.ceil(Math.sqrt(frames.size));
  const rows = Math.ceil(frames.size / columns);
  const maxSheetPixels = Math.floor(limits.maxBytes / 6);
  const scale = Math.min(1, limits.maxWidth / (columns * width), limits.maxHeight / (rows * height),
    Math.sqrt(maxSheetPixels / (columns * rows * width * height)));
  const w = Math.max(1, Math.floor(width * scale));
  const h = Math.max(1, Math.floor(height * scale));
  const stride = columns * w;
  const sheet = new Uint32Array(stride * rows * h);
  const canvas = new Uint32Array(width * height);
  const rgba = new Uint8Array(canvas.buffer);
  let previous: Uint32Array | undefined;
  let tile = 0;
  for (let i = 0; i < count; i++) {
    const f = gif.frameInfo(i);
    if (f.disposal === 3) (previous ??= new Uint32Array(canvas.length)).set(canvas);
    gif.decodeAndBlitFrameRGBA(i, rgba);
    if (frames.has(i)) {
      const offset = Math.floor(tile / columns) * h * stride + (tile % columns) * w;
      for (let y = 0; y < h; y++) {
        const src = Math.floor(y * height / h) * width;
        for (let x = 0; x < w; x++)
          sheet[offset + y * stride + x] = canvas[src + Math.floor(x * width / w)]!;
      }
      tile++;
    }
    if (f.disposal === 3 && previous) canvas.set(previous);
    if (f.disposal === 2) {
      for (let y = f.y; y < f.y + f.height; y++)
        canvas.fill(0, y * width + f.x, y * width + f.x + f.width);
    }
  }
  const png = encode({ width: stride, height: h * rows, data: new Uint8Array(sheet.buffer), channels: 4 });
  const image: ImageContent = { type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") };
  if (image.data.length > limits.maxBytes || stride > limits.maxWidth || h * rows > limits.maxHeight)
    throw new Error("GIF preview exceeds model limits");
  if (count === 1) return [image];
  return [{ type: "text", text: `[Animated GIF: ${tile} of ${count} frames in playback order, left to right, ${columns} per row.]` }, image];
}

if (import.meta.main) {
  const data = Buffer.from(await Bun.stdin.arrayBuffer());
  await Bun.write(Bun.stdout, JSON.stringify(gifPreview(data, JSON.parse(process.argv[2]!))));
}
