// Image -> ASCII art. Works in the page (content script) and the service worker.
(() => {
  const RAMP = " .:-=+*#%@"; // dark background: denser char = brighter pixel

  async function fromBlob(blob, cols = 64, cellRatio = 0.6) {
    const bmp = await createImageBitmap(blob);
    const rows = Math.max(1, Math.round((bmp.height / bmp.width) * cols * cellRatio));
    const canvas = new OffscreenCanvas(cols, rows);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bmp, 0, 0, cols, rows);
    if (bmp.close) bmp.close();
    const d = ctx.getImageData(0, 0, cols, rows).data;
    const lines = [];
    for (let y = 0; y < rows; y++) {
      let line = "";
      for (let x = 0; x < cols; x++) {
        const i = (y * cols + x) * 4;
        const lum = ((0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) * d[i + 3]) / 65025;
        line += RAMP[Math.min(RAMP.length - 1, Math.floor(lum * RAMP.length))];
      }
      lines.push(line.replace(/\s+$/, ""));
    }
    return lines.join("\n");
  }

  self.FBT_ASCII = { fromBlob };
})();
