/** Which of `choices` reads best as text on `background`. Any CSS colors, as the page's theme has them. */
export function readableOn(background: string, choices: readonly string[]): string {
  const behind = luminance(background);
  const contrast = (color: string) => {
    const [dark, light] = [behind, luminance(color)].sort((a, b) => a - b) as [number, number];
    return (light + 0.05) / (dark + 0.05);
  };
  return choices.reduce((best, choice) => (contrast(choice) > contrast(best) ? choice : best));
}

/** As WCAG has it: 0 for black, 1 for white. The browser says what the color is, by painting it. */
function luminance(color: string): number {
  const canvas = new OffscreenCanvas(1, 1).getContext("2d")!;
  canvas.fillStyle = color;
  canvas.fillRect(0, 0, 1, 1);
  const [red, green, blue] = [...canvas.getImageData(0, 0, 1, 1).data].map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
