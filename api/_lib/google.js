// Ferramentas de servidor para falar com o Google/Firebase usando a conta de
// servico do projeto (variavel FIREBASE_SERVICE_ACCOUNT, o JSON inteiro).
// Sem bibliotecas: assina o pedido de token com a chave privada e usa as APIs
// REST do Firestore e do login do Firebase (Identity Toolkit).
// Arquivos em api/_lib nao viram enderecos na Vercel.

import crypto from 'node:crypto';

export const PROJECT_ID = 'escola-ponte-saber';

export function contaServico() {
  try {
    const j = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '');
    return j && j.client_email && j.private_key ? j : null;
  } catch (e) {
    return null;
  }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

let _token = null;
export async function tokenServico() {
  const sa = contaServico();
  if (!sa) throw new Error('Conta de serviço do Firebase não configurada');
  const agora = Math.floor(Date.now() / 1000);
  if (_token && _token.exp - 60 > agora) return _token.valor;
  const cab = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    iat: agora, exp: agora + 3600,
  }));
  const ass = crypto.createSign('RSA-SHA256').update(`${cab}.${corpo}`).sign(sa.private_key);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${cab}.${corpo}.${b64url(ass)}` }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('conta de serviço recusada pelo Google: ' + (j.error_description || j.error || `HTTP ${r.status}`));
  _token = { valor: j.access_token, exp: agora + Number(j.expires_in || 3600) };
  return _token.valor;
}

// ── Firestore ────────────────────────────────────────────────────────────
export function deFirestore(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(deFirestore);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) out[k] = deFirestore(val);
    return out;
  }
  return null;
}

// Lê o campo "data" de appdata/<docId> com a conta de serviço (não depende das regras)
export async function lerDocApp(docId) {
  const token = await tokenServico();
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/appdata/${encodeURIComponent(docId)}`;
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Firestore ${docId}: HTTP ${r.status}`);
  const j = await r.json();
  return j.fields?.data ? deFirestore(j.fields.data) : null;
}

// ── Login do Firebase (Identity Toolkit, modo administrador) ─────────────
async function idt(caminho, corpo) {
  const token = await tokenServico();
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/${caminho}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(corpo),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j?.error?.message || `HTTP ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status });
  }
  return j;
}
export async function contasPorId(ids) {
  if (!ids.length) return [];
  const todas = [];
  for (let i = 0; i < ids.length; i += 100) {
    const j = await idt('accounts:lookup', { localId: ids.slice(i, i + 100) });
    todas.push(...(j.users || []));
  }
  return todas;
}
export const criarConta = (dados) => idt('accounts', dados);
export const atualizarConta = (dados) => idt('accounts:update', dados);

// ── Conferir o token de login do Firebase que o navegador mandou ─────────
let _certs = null;
async function certsFirebase() {
  if (_certs && _certs.ate > Date.now()) return _certs.mapa;
  const r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  const mapa = await r.json();
  const idade = Number((r.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
  _certs = { mapa, ate: Date.now() + idade * 1000 };
  return mapa;
}
export async function verificarIdToken(token) {
  const partes = String(token || '').split('.');
  if (partes.length !== 3) return null;
  let cab, dados;
  try {
    cab = JSON.parse(Buffer.from(partes[0], 'base64url').toString());
    dados = JSON.parse(Buffer.from(partes[1], 'base64url').toString());
  } catch (e) { return null; }
  if (cab.alg !== 'RS256') return null;
  const cert = (await certsFirebase())[cab.kid];
  if (!cert) return null;
  const ok = crypto.createVerify('RSA-SHA256').update(`${partes[0]}.${partes[1]}`).verify(cert, Buffer.from(partes[2], 'base64url'));
  if (!ok) return null;
  const agora = Math.floor(Date.now() / 1000);
  if (dados.aud !== PROJECT_ID || dados.iss !== `https://securetoken.google.com/${PROJECT_ID}`) return null;
  if (!dados.sub || dados.exp <= agora || dados.iat > agora + 300) return null;
  return dados;
}

// ── Regras compartilhadas com o app ──────────────────────────────────────
// Mesmo resumo de senha que o app usava (para conferir na migração)
export function hashPwAntigo(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h.toString(36);
}
// O login do Firebase exige no mínimo 6 caracteres; o app aceitava 4.
// A senha da pessoa ganha um complemento fixo (igual no app e aqui).
export const senhaFirebase = (s) => `ps!${s}!ponte`;
export function emailDoLogin(usuario) {
  const u = String(usuario || '').trim().toLowerCase();
  const limpo = /^[a-z0-9]+([._-][a-z0-9]+)*$/.test(u) ? u : 'u-' + Buffer.from(u).toString('hex');
  return `${limpo}@usuarios.escola-ponte-saber.app`;
}
