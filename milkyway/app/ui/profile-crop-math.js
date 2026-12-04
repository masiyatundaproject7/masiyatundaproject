export function calculateCropSourceRect({
  naturalWidth,
  naturalHeight,
  frameWidth,
  frameHeight,
  scale,
  panX = 0,
  panY = 0,
}) {
  const values = [naturalWidth, naturalHeight, frameWidth, frameHeight, scale, panX, panY];
  if (!values.every(Number.isFinite)
    || naturalWidth <= 0 || naturalHeight <= 0 || frameWidth <= 0 || frameHeight <= 0 || scale <= 0) return null;

  const width = Math.min(naturalWidth, frameWidth / scale);
  const height = Math.min(naturalHeight, frameHeight / scale);
  const maxX = naturalWidth - width;
  const maxY = naturalHeight - height;
  const x = Math.max(0, Math.min(maxX, (naturalWidth - width) / 2 - panX / scale));
  const y = Math.max(0, Math.min(maxY, (naturalHeight - height) / 2 - panY / scale));

  return { x, y, width, height };
}
