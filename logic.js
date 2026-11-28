// Same naming rules as the Android app (src/logic.ts) so web uploads land in the same Drive layout.
// shortcut: copied, not shared with src/logic.ts; keep both in sync when a naming rule changes.

export const FOLDER_MIME = 'application/vnd.google-apps.folder';

const pad = (n) => String(n).padStart(2, '0');

/** 2026_11_20 */
export const dateFolderName = (d) => `${d.getFullYear()}_${pad(d.getMonth() + 1)}_${pad(d.getDate())}`;

/** 20261120_093512 */
export const fileStamp = (d) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

export const sanitizeOrderId = (raw) => raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_');

/** Next N for `<order>_Anh<N>.jpg`, from the names already in the order folder. */
export function nextPhotoNumber(orderId, names) {
  const escaped = orderId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}_Anh(\\d+)\\.(jpg|jpeg|png)$`, 'i');
  let max = 0;
  for (const n of names) {
    const m = re.exec(n);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/** Next byte Drive expects from a 308 `Range: bytes=0-N` header; `fallback` when the header is missing. */
export const nextOffset = (range, fallback) => (range ? Number(range.split('-')[1]) + 1 : fallback);

/** File extension for the Drive name: iPhone videos are .mov, photos come through Safari as JPEG. */
export function extFor(file) {
  if (file.type === 'image/jpeg') return 'jpg';
  const fromName = /\.([a-z0-9]+)$/i.exec(file.name || '')?.[1]?.toLowerCase();
  if (fromName) return fromName === 'jpeg' ? 'jpg' : fromName;
  if (file.type === 'video/quicktime') return 'mov';
  return file.type.startsWith('video/') ? 'mp4' : 'jpg';
}
