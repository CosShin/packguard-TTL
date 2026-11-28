// PackGuard web (iPhone stop-gap): sign in, pick an order, capture with the iPhone camera, choose files,
// upload into the same Drive layout as the Android app: PackGuard_Orders/<yyyy_MM_dd>/<order>/...
import { FOLDER_MIME, dateFolderName, extFor, fileStamp, nextOffset, nextPhotoNumber, sanitizeOrderId } from './logic.js';

// Google Cloud > Google Auth Platform > Clients > "Web application" client, origin https://cosshin.github.io
const CLIENT_ID = '765534182822-0so8cvbj5j2jqeauajov3geq7h1ek009.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/drive';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const ROOT = 'PackGuard_Orders';
const CHUNK = 4 * 1024 * 1024; // Drive wants multiples of 256 KB

const $ = (id) => document.getElementById(id);
let token = null;
let tokenExp = 0;
let tokenClient = null;
let order = null;
let items = []; // { id, file, kind, url, picked, error }
let busy = false;

// ---------- auth (Google Identity Services token flow) ----------

try {
  const saved = JSON.parse(sessionStorage.getItem('pg-token') || 'null');
  if (saved && saved.exp > Date.now()) ({ token, exp: tokenExp } = saved);
} catch {}

/** Must be called straight from a tap: Safari blocks the Google popup otherwise. */
function requestToken() {
  return new Promise((resolve, reject) => {
    if (!window.google?.accounts?.oauth2) return reject(new Error('Chưa tải xong Google, thử lại sau vài giây.'));
    tokenClient ??= google.accounts.oauth2.initTokenClient({ client_id: CLIENT_ID, scope: SCOPE, callback: () => {} });
    tokenClient.callback = (r) => {
      if (r.error) return reject(new Error(r.error_description || r.error));
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) return reject(new Error('Cần cho phép quyền Google Drive thì mới lưu được video.'));
      token = r.access_token;
      tokenExp = Date.now() + (Number(r.expires_in) - 120) * 1000;
      try { sessionStorage.setItem('pg-token', JSON.stringify({ token, exp: tokenExp })); } catch {}
      resolve();
    };
    tokenClient.error_callback = (e) => reject(new Error(e?.message || e?.type || 'Đăng nhập bị hủy'));
    tokenClient.requestAccessToken({ prompt: '' });
  });
}
const tokenValid = () => token && Date.now() < tokenExp;
const ensureToken = () => (tokenValid() ? Promise.resolve() : requestToken());

// ---------- Drive ----------

async function driveError(res) {
  const body = await res.text().catch(() => '');
  try {
    const e = JSON.parse(body).error;
    if (e?.errors?.[0]?.reason === 'storageQuotaExceeded') return 'Bộ nhớ tài khoản Google đã đầy (15 GB dùng chung Drive, Gmail, Ảnh).';
    return `Google Drive ${res.status}: ${e?.message ?? body.slice(0, 200)}`;
  } catch {
    return `Google Drive ${res.status}`;
  }
}

async function api(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  if (res.status === 401) {
    token = null;
    throw new Error('Phiên đăng nhập hết hạn: bấm lại nút để tiếp tục.');
  }
  if (!res.ok) throw new Error(await driveError(res));
  return res;
}
const json = async (url, init) => (await api(url, init)).json();
const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const list = (q, fields = 'files(id,name)') =>
  json(`${API}/files?${new URLSearchParams({ q, spaces: 'drive', pageSize: '1000', fields })}`).then((r) => r.files ?? []);
const createFolder = (name, parent) =>
  json(`${API}/files?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parent ? { parents: [parent] } : {}) }),
  });

/** Same rule as the app: a PackGuard_Orders folder shared by the shop owner wins over this account's own. */
let rootP = null;
function shopRoot() {
  return (rootP ??= (async () => {
    const hits = await list(`name = ${quote(ROOT)} and mimeType = '${FOLDER_MIME}' and trashed = false`, 'files(id,ownedByMe,owners(emailAddress))');
    const pick = hits.find((f) => !f.ownedByMe) ?? hits[0];
    if (pick) return { id: pick.id, ownedByMe: !!pick.ownedByMe, owner: pick.owners?.[0]?.emailAddress ?? '' };
    return { id: (await createFolder(ROOT)).id, ownedByMe: true, owner: '' };
  })().catch((e) => {
    rootP = null;
    throw e;
  }));
}

async function findOrCreate(name, parent) {
  const hit = await list(`name = ${quote(name)} and mimeType = '${FOLDER_MIME}' and trashed = false and ${quote(parent)} in parents`);
  return hit[0]?.id ?? (await createFolder(name, parent)).id;
}

function putChunk(session, range, mime, body) {
  return fetch(session, { method: 'PUT', headers: { 'Content-Range': range, 'Content-Type': mime }, body: body ?? '' });
}

/** Resumable upload in 4 MB slices; a failed slice asks Drive how far it got and carries on. */
async function uploadFile(file, name, parent, onProgress) {
  const mime = file.type || 'application/octet-stream';
  const init = await api(`${UPLOAD}/files?uploadType=resumable&fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(file.size) },
    body: JSON.stringify({ name, parents: [parent], mimeType: mime }),
  });
  const session = init.headers.get('location');
  if (!session) throw new Error('Google Drive không mở được phiên tải lên.');
  let offset = 0;
  let failures = 0;
  for (;;) {
    const end = Math.min(offset + CHUNK, file.size);
    let res;
    try {
      res = await putChunk(session, file.size === 0 ? 'bytes */0' : `bytes ${offset}-${end - 1}/${file.size}`, mime, file.slice(offset, end));
    } catch (e) {
      if (++failures > 3) throw e;
      const st = await putChunk(session, `bytes */${file.size}`, mime).catch(() => null);
      if (st && (st.status === 200 || st.status === 201)) return;
      if (st && st.status === 308) offset = nextOffset(st.headers.get('range'), offset);
      continue;
    }
    if (res.status === 200 || res.status === 201) return onProgress(1);
    if (res.status !== 308) throw new Error(await driveError(res));
    offset = nextOffset(res.headers.get('range'), end); // Range may be hidden by CORS: then Drive took the whole slice
    failures = 0;
    onProgress(offset / file.size);
  }
}

// ---------- UI ----------

function show(id, on) {
  $(id).hidden = !on;
}

function setStatus(text, error = false) {
  $('status').textContent = text;
  $('status').className = error ? 'error' : '';
}

async function enterApp() {
  show('signin', false);
  show('account', true);
  show('pickOrder', !order);
  show('order', !!order);
  try {
    const about = await json(`${API}/about?fields=user(emailAddress)`);
    $('who').textContent = about.user?.emailAddress ?? '';
    const root = await shopRoot();
    $('where').textContent = root.ownedByMe ? 'Lưu vào Drive của tài khoản này' : `Lưu vào thư mục shop của ${root.owner}`;
  } catch (e) {
    $('where').textContent = e.message;
  }
}

$('btnSignIn').onclick = () =>
  requestToken()
    .then(enterApp)
    .catch((e) => alert(e.message));

$('btnSignOut').onclick = () => {
  if (items.length && !confirm('Còn tệp chưa tải lên sẽ bị bỏ. Đăng xuất?')) return;
  if (token) google.accounts.oauth2.revoke(token, () => {});
  token = null;
  rootP = null;
  try { sessionStorage.removeItem('pg-token'); } catch {}
  location.reload();
};

$('btnStart').onclick = () => {
  const id = sanitizeOrderId($('orderInput').value);
  if (!id) return alert('Nhập mã đơn hàng trước.');
  order = id;
  $('orderName').textContent = id;
  show('pickOrder', false);
  show('order', true);
};
$('orderInput').onkeydown = (e) => e.key === 'Enter' && $('btnStart').click();

$('btnChangeOrder').onclick = () => {
  if (busy) return;
  if (items.length && !confirm(`${items.length} tệp chưa tải lên sẽ bị bỏ. Đổi đơn?`)) return;
  clearItems();
  order = null;
  $('orderInput').value = '';
  show('order', false);
  show('pickOrder', true);
};

function addFiles(fileList) {
  for (const file of fileList) {
    items.push({ id: crypto.randomUUID(), file, kind: file.type.startsWith('video/') ? 'video' : 'image', url: URL.createObjectURL(file), picked: true, error: '' });
  }
  render();
}
for (const id of ['inVideo', 'inPhoto', 'inLibrary']) {
  $(id).onchange = (e) => {
    addFiles(e.target.files);
    e.target.value = ''; // same file can be picked again
  };
}

function clearItems() {
  items.forEach((x) => URL.revokeObjectURL(x.url));
  items = [];
  render();
}

function render() {
  const grid = $('grid');
  grid.replaceChildren(
    ...items.map((x) => {
      const tile = document.createElement('div');
      tile.className = `tile${x.picked ? '' : ' off'}`;
      const media = document.createElement(x.kind === 'video' ? 'video' : 'img');
      media.src = x.url;
      if (x.kind === 'video') Object.assign(media, { controls: true, playsInline: true, preload: 'metadata', muted: true });
      const label = document.createElement('label');
      label.textContent = x.picked ? '✓' : '';
      label.onclick = () => {
        if (busy) return;
        x.picked = !x.picked;
        render();
      };
      tile.append(media, label);
      if (x.error) {
        const err = document.createElement('div');
        err.className = 'err';
        err.textContent = x.error;
        tile.append(err);
      }
      return tile;
    }),
  );
  const n = items.filter((x) => x.picked).length;
  $('btnUpload').textContent = busy ? 'Đang tải lên…' : `Tải lên ${n} tệp`;
  $('btnUpload').disabled = busy || n === 0;
}

$('btnUpload').onclick = () => {
  // Token first, inside the tap: Safari only allows the Google popup from a user gesture.
  ensureToken()
    .then(uploadPicked)
    .catch((e) => setStatus(e.message, true));
};

async function uploadPicked() {
  const picked = items.filter((x) => x.picked);
  const dropped = items.filter((x) => !x.picked);
  if (dropped.length && !confirm(`${dropped.length} tệp không chọn sẽ bị bỏ, không tải lên. Tiếp tục?`)) return;
  dropped.forEach((x) => URL.revokeObjectURL(x.url));
  items = picked;
  busy = true;
  render();
  $('bar').hidden = false;
  let done = 0;
  try {
    const now = new Date();
    const folder = await findOrCreate(order, await findOrCreate(dateFolderName(now), (await shopRoot()).id));
    let nextPhoto = nextPhotoNumber(order, (await list(`${quote(folder)} in parents and trashed = false`)).map((f) => f.name));
    for (const x of [...items]) {
      const name =
        x.kind === 'video'
          ? `${order}_${fileStamp(new Date(x.file.lastModified || Date.now()))}.${extFor(x.file)}`
          : `${order}_Anh${nextPhoto++}.${extFor(x.file)}`;
      const progress = (p) => {
        $('bar').value = p;
        setStatus(`Đang tải ${done + 1}/${picked.length}: ${name} (${p > 0 ? Math.round(p * 100) + '%' : 'đang tải…'})`);
      };
      progress(0);
      x.error = '';
      try {
        await uploadFile(x.file, name, folder, progress);
        URL.revokeObjectURL(x.url);
        items = items.filter((y) => y !== x);
        done++;
      } catch (e) {
        x.error = e.message; // keep it on screen to retry or untick
      }
      render();
    }
    const failed = items.length;
    setStatus(failed ? `Xong ${done}/${picked.length}. ${failed} tệp lỗi: bấm Tải lên để thử lại.` : `Đã tải lên ${done} tệp.`, failed > 0);
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    busy = false;
    $('bar').hidden = true;
    render();
  }
}

window.addEventListener('beforeunload', (e) => {
  if (items.length) e.preventDefault(); // captured videos live only in this tab until uploaded
});

if (tokenValid()) enterApp();
