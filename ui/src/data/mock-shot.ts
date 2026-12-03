// Mock mode only: a stand-in "screenshot" for a kept image, drawn as an SVG page sketch whose size and
// theme follow the file name the way `factory screenshot` names them (`board-390-dark.png`).

export function mockShotUrl(name: string): string {
  const m = /-(\d{3,4})(-dark)?\.[a-z]+$/i.exec(name);
  const w = m ? Number(m[1]) : 1280;
  const dark = !!m?.[2];
  const h = w >= 600 ? 900 : 844;
  const bg = dark ? "#111312" : "#f4f2ec";
  const panel = dark ? "#1c1f1d" : "#ffffff";
  const line = dark ? "#2c302d" : "#e2ded4";
  const ink = dark ? "#e9e6dc" : "#22241f";
  const wide = w >= 600;
  const side = wide ? 220 : 0;
  const cards = Array.from({ length: wide ? 6 : 4 }, (_, i) => {
    const cols = wide ? 3 : 1;
    const cw = (w - side - 48 - (cols - 1) * 16) / cols;
    const x = side + 24 + (i % cols) * (cw + 16);
    const y = 120 + Math.floor(i / cols) * 170;
    return `<rect x="${x}" y="${y}" width="${cw}" height="150" rx="14" fill="${panel}" stroke="${line}"/>`
      + `<rect x="${x + 16}" y="${y + 20}" width="${cw * 0.55}" height="12" rx="6" fill="${ink}" opacity=".7"/>`
      + `<rect x="${x + 16}" y="${y + 44}" width="${cw * 0.8}" height="8" rx="4" fill="${ink}" opacity=".25"/>`
      + `<rect x="${x + 16}" y="${y + 60}" width="${cw * 0.7}" height="8" rx="4" fill="${ink}" opacity=".25"/>`
      + `<rect x="${x + 16}" y="${y + 112}" width="64" height="18" rx="9" fill="#b6e34a" opacity=".85"/>`;
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + `<rect width="${w}" height="${h}" fill="${bg}"/>`
    + (wide ? `<rect width="${side}" height="${h}" fill="${panel}" stroke="${line}"/>` + [0, 1, 2, 3, 4].map((i) => `<rect x="20" y="${80 + i * 36}" width="${120 - i * 8}" height="10" rx="5" fill="${ink}" opacity=".35"/>`).join("") : "")
    + `<rect x="${side + 24}" y="40" width="${Math.min(320, w - side - 48)}" height="22" rx="8" fill="${ink}" opacity=".85"/>`
    + cards
    + `<text x="${w - 16}" y="${h - 16}" text-anchor="end" font-family="monospace" font-size="${wide ? 14 : 12}" fill="${ink}" opacity=".45">${name.replace(/[<&>]/g, "")}</text>`
    + `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
