// Ponte servidor a servidor entre o App Pedagogico e o FinanceDesk.
// O navegador chama /api/fd-proxy?recurso=... com a chave no cabecalho
// X-API-Key; daqui a chamada segue para a API publica do FinanceDesk
// (docs/integracao-pedagogico.md no repositorio do financeiro).
//
// Fontes de cada dado: alunos, turmas e funcionarios vem do FinanceDesk;
// o calendario escolar sai daqui (PUT) e pode ser conferido (GET).
// So os recursos e parametros abaixo passam: o proxy nao abre o FinanceDesk
// inteiro para quem tiver a chave.

const BASES = [
  process.env.FD_BASE || 'https://www.gerenciaeps.com.br',
  'https://financedesk-tan.vercel.app',   // endereco antigo: so se o novo nao responder
];

const RECURSOS = {
  alunos:       { metodos: ['GET'],        params: ['desde', 'atualizado_desde', 'limite', 'pagina'] },
  turmas:       { metodos: ['GET'],        params: [] },
  funcionarios: { metodos: ['GET'],        params: [] },
  calendario:   { metodos: ['GET', 'PUT'], params: ['ano'] },
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'X-API-Key, Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { return res.status(204).end(); }

  const apiKey = req.headers['x-api-key'];
  if (!apiKey) { return res.status(401).json({ erro: 'Falta o cabeçalho X-API-Key' }); }

  const recurso = String(req.query.recurso || 'alunos');
  const conf = RECURSOS[recurso];
  if (!conf) { return res.status(404).json({ erro: 'Recurso desconhecido' }); }
  if (!conf.metodos.includes(req.method)) { return res.status(405).json({ erro: 'Método não permitido' }); }

  const params = new URLSearchParams();
  for (const p of conf.params) {
    if (req.query[p] != null && req.query[p] !== '') params.set(p, String(req.query[p]));
  }
  const qs = params.toString();

  const init = { method: req.method, headers: { 'X-API-Key': apiKey } };
  if (req.method === 'PUT') {
    const corpo = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    if (corpo.length > 200000) { return res.status(413).json({ erro: 'Corpo grande demais' }); }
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
