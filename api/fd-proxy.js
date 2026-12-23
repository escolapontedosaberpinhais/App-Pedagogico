// Ponte servidor a servidor entre o App Pedagogico e o FinanceDesk.
//
// Quem chama precisa ter entrado com a conta Google: o navegador manda o
// token do Google (Authorization: Bearer ...), este servidor confere o token
// com o proprio Google e so aceita os e-mails da lista FD_USUARIOS_PERMITIDOS
// (variavel de ambiente da Vercel), cada um com o seu papel. A chave do
// financeiro fica em FD_API_KEY, tambem so no servidor.
//
// Variaveis de ambiente:
//   FD_API_KEY               chave de API do FinanceDesk
//   FD_GOOGLE_CLIENT_ID      Client ID (Web) do Google para o "Entrar com Google"
//                            (se faltar, usa GOOGLE_OAUTH_CLIENT_ID)
//   FD_USUARIOS_PERMITIDOS   "email1:diretor,email2:secretaria,email3:pedagoga"
//   FD_BASE                  opcional: endereco do FinanceDesk
//
// Recursos (documentacao do contrato no repositorio do financeiro):
//   config                 publico: { googleClientId, chaveServidor }
//   alunos, turmas, funcionarios  GET
//   calendario             GET e PUT

const BASES = [
  process.env.FD_BASE || 'https://www.gerenciaeps.com.br',
  'https://financedesk-tan.vercel.app',   // endereco antigo: so se o novo nao responder
];

const LEITURA = ['diretor', 'secretaria', 'pedagoga'];
const RECURSOS = {
  alunos:       { metodos: { GET: LEITURA },                       params: ['desde', 'atualizado_desde', 'limite', 'pagina'] },
  turmas:       { metodos: { GET: LEITURA },                       params: [] },
  funcionarios: { metodos: { GET: LEITURA },                       params: [] },
  calendario:   { metodos: { GET: LEITURA, PUT: ['diretor', 'pedagoga', 'secretaria'] }, params: ['ano'] },
};

function clientId() {
  return process.env.FD_GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || '';
}

function permitidos() {
  const mapa = {};
  String(process.env.FD_USUARIOS_PERMITIDOS || '').split(/[,;\n]/).forEach(item => {
    const [email, papel] = item.split(':').map(s => (s || '').trim().toLowerCase());
    if (email && papel) mapa[email] = papel;
  });
  return mapa;
}

// Token do Google conferido pelo proprio Google; guarda o resultado por
// alguns minutos para nao consultar a cada chamada.
const cacheTokens = new Map();
async function conferirGoogle(token) {
  const agora = Date.now();
  const c = cacheTokens.get(token);
  if (c && c.ate > agora) return c.info;
  const resp = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token));
  if (!resp.ok) return null;
  const info = await resp.json();
  const expMs = Number(info.exp) * 1000;
  const valido = info.aud === clientId()
    && (info.iss === 'accounts.google.com' || info.iss === 'https://accounts.google.com')
    && (info.email_verified === true || info.email_verified === 'true')
    && expMs > agora;
  if (!valido) return null;
  if (cacheTokens.size > 500) cacheTokens.clear();
  cacheTokens.set(token, { info, ate: Math.min(expMs, agora + 5 * 60 * 1000) });
  return info;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const recurso = String(req.query.recurso || 'alunos');

  if (recurso === 'config') {
    return res.status(200).json({ googleClientId: clientId(), chaveServidor: !!process.env.FD_API_KEY });
  }

  const conf = RECURSOS[recurso];
  if (!conf) return res.status(404).json({ erro: 'Recurso desconhecido' });
  const papeisDoMetodo = conf.metodos[req.method];
  if (!papeisDoMetodo) return res.status(405).json({ erro: 'Método não permitido' });

  // Quem está chamando
  if (!clientId()) return res.status(503).json({ erro: 'Login com Google não configurado no servidor' });
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return res.status(401).json({ erro: 'Entre com a conta Google para usar o financeiro' });
  let info = null;
  try { info = await conferirGoogle(token); } catch (e) { return res.status(502).json({ erro: 'Não foi possível conferir o login com o Google' }); }
  if (!info) return res.status(401).json({ erro: 'Login do Google expirado; entre de novo' });
  const papel = permitidos()[String(info.email || '').toLowerCase()];
  if (!papel) return res.status(403).json({ erro: 'Este e-mail não está autorizado a usar o financeiro' });
  if (!papeisDoMetodo.includes(papel)) return res.status(403).json({ erro: 'Seu perfil não pode fazer isto' });

  // Chave: a do servidor. Enquanto ela não estiver cadastrada, aceita a que o
  // app ainda tiver guardada (transição), sempre exigindo o login acima.
  const apiKey = process.env.FD_API_KEY || req.headers['x-api-key'];
  if (!apiKey) return res.status(503).json({ erro: 'Chave do financeiro não configurada no servidor' });

  const params = new URLSearchParams();
  for (const p of conf.params) {
    if (req.query[p] != null && req.query[p] !== '') params.set(p, String(req.query[p]));
  }
  const qs = params.toString();

  const init = { method: req.method, headers: { 'X-API-Key': apiKey } };
  if (req.method === 'PUT') {
    const corpo = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    if (corpo.length > 200000) return res.status(413).json({ erro: 'Corpo grande demais' });
    init.headers['Content-Type'] = 'application/json';
    init.body = corpo;
  }

  let ultimoErro = null;
  for (const base of BASES) {
    try {
      const resp = await fetch(`${base}/api/public/${recurso}${qs ? '?' + qs : ''}`, init);
      const ra = resp.headers.get('retry-after');
      if (ra) res.setHeader('Retry-After', ra);
      const texto = await resp.text();
      let body;
      try { body = JSON.parse(texto); } catch { body = { erro: texto.slice(0, 300) || `HTTP ${resp.status}` }; }
      return res.status(resp.status).json(body);
    } catch (e) {
      ultimoErro = e;   // falha de rede: tenta o proximo endereco (o PUT e idempotente)
    }
  }
  return res.status(502).json({ erro: 'FinanceDesk não respondeu', detalhe: ultimoErro?.message });
}
