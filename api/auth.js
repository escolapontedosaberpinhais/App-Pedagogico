// Login seguro (Firebase Authentication) — fase de migração.
//
// GET  ?acao=status                  público: { configurado }
// POST { acao:'migrar', usuario, senha }
//      Primeiro login depois da atualização: confere a senha antiga e cria a
//      conta segura com a MESMA senha e o perfil da pessoa. Só uma vez por
//      pessoa: se a conta já existe, não mexe nela.
// POST { acao:'perfil' }                (qualquer pessoa logada) acerta o próprio perfil
// POST { acao:'senha', id, senha }      (só direção, com login seguro)
//      Define a senha de alguém (cria a conta se ainda não existir).
// POST { acao:'desativar', id }        (só direção) bloqueia a conta de quem foi excluído
// POST { acao:'sincronizar' }          (só direção, com login seguro)
//      Acerta perfil, e-mail de login e bloqueio de quem saiu; devolve quem já migrou.
//
// Variável de ambiente: FIREBASE_SERVICE_ACCOUNT (JSON da conta de serviço).

import {
  contaServico, lerDocApp, contasPorId, criarConta, atualizarConta,
  verificarIdToken, hashPwAntigo, senhaFirebase, emailDoLogin,
} from './_lib/google.js';

const PAPEIS = ['diretor', 'pedagoga', 'professora', 'secretaria'];

// Limite simples de tentativas de migração (por instância do servidor)
const tentativas = new Map();
function excedeu(chave, max = 8, janelaMs = 10 * 60 * 1000) {
  const agora = Date.now();
  const lista = (tentativas.get(chave) || []).filter(t => agora - t < janelaMs);
  lista.push(agora);
  tentativas.set(chave, lista);
  if (tentativas.size > 2000) tentativas.clear();
  return lista.length > max;
}

function claimsDe(u) { return JSON.stringify({ papel: PAPEIS.includes(u.papel) ? u.papel : 'professora' }); }

async function direcaoDoPedido(req) {
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const dados = await verificarIdToken(token);
  return dados && dados.papel === 'diretor' ? dados : null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const acao = String((req.method === 'GET' ? req.query.acao : req.body?.acao) || '');

  if (req.method === 'GET' && acao === 'status') {
    return res.status(200).json({ configurado: !!contaServico() });
  }
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não permitido' });
  if (!contaServico()) return res.status(503).json({ erro: 'Login seguro ainda não configurado no servidor' });

  try {
    if (acao === 'migrar') {
      const usuario = String(req.body.usuario || '').trim().toLowerCase();
      const senha = String(req.body.senha || '');
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (!usuario || !senha) return res.status(400).json({ erro: 'Informe usuário e senha' });
      if (excedeu('ip:' + ip) || excedeu('u:' + usuario, 5)) return res.status(429).json({ erro: 'Muitas tentativas. Aguarde alguns minutos.' });
      const usuarios = (await lerDocApp('usuarios')) || [];
      const u = usuarios.find(x => String(x.usuario || '').toLowerCase() === usuario);
      if (!u || u.senha !== hashPwAntigo(senha)) return res.status(401).json({ erro: 'Usuário ou senha incorretos' });
      const [existente] = await contasPorId([String(u.id)]);
      if (existente) return res.status(200).json({ jaMigrado: true });
      await criarConta({ localId: String(u.id), email: emailDoLogin(u.usuario), password: senhaFirebase(senha), displayName: u.nome || u.usuario, emailVerified: true });
      await atualizarConta({ localId: String(u.id), customAttributes: claimsDe(u) });
      return res.status(200).json({ criado: true });
    }

    // A própria pessoa: acerta o perfil da conta com o que está no cadastro
    if (acao === 'perfil') {
      const auth = String(req.headers.authorization || '');
      const eu = await verificarIdToken(auth.startsWith('Bearer ') ? auth.slice(7) : '');
      if (!eu) return res.status(401).json({ erro: 'Entre de novo no app' });
      const u = ((await lerDocApp('usuarios')) || []).find(x => String(x.id) === String(eu.sub));
      if (!u) return res.status(404).json({ erro: 'Cadastro não encontrado' });
      await atualizarConta({ localId: String(u.id), customAttributes: claimsDe(u) });
      return res.status(200).json({ ok: true });
    }

    // Daqui para baixo: só a direção, com login seguro
    const dir = await direcaoDoPedido(req);
    if (!dir) return res.status(403).json({ erro: 'Só a direção, com login seguro, pode fazer isto' });
    const usuarios = (await lerDocApp('usuarios')) || [];

    if (acao === 'senha') {
      // O cadastro pode ainda não ter chegado ao banco (acabou de ser salvo):
      // nesse caso vale o que a direção mandou.
      const b = req.body || {};
      const u = usuarios.find(x => String(x.id) === String(b.id))
        || (b.id && b.usuario ? { id: String(b.id), usuario: String(b.usuario), nome: String(b.nome || b.usuario), papel: String(b.papel || 'professora') } : null);
      const senha = String(b.senha || '');
      if (!u) return res.status(404).json({ erro: 'Usuário não encontrado' });
      if (senha.length < 4) return res.status(400).json({ erro: 'A senha precisa ter ao menos 4 caracteres' });
      const [existente] = await contasPorId([String(u.id)]);
      if (existente) {
        await atualizarConta({ localId: String(u.id), password: senhaFirebase(senha), email: emailDoLogin(u.usuario), disableUser: false, customAttributes: claimsDe(u) });
      } else {
        await criarConta({ localId: String(u.id), email: emailDoLogin(u.usuario), password: senhaFirebase(senha), displayName: u.nome || u.usuario, emailVerified: true });
        await atualizarConta({ localId: String(u.id), customAttributes: claimsDe(u) });
      }
      return res.status(200).json({ ok: true });
    }

    if (acao === 'desativar') {
      // Usuário excluído do app: a conta segura fica bloqueada (não some, para auditoria)
      const id = String(req.body.id || '');
      if (!id) return res.status(400).json({ erro: 'Informe o usuário' });
      const [existente] = await contasPorId([id]);
      if (existente) await atualizarConta({ localId: id, disableUser: true });
      return res.status(200).json({ ok: true });
    }

    if (acao === 'sincronizar') {
      const ids = usuarios.map(u => String(u.id));
      const contas = await contasPorId(ids);
      const porId = new Map(contas.map(c => [c.localId, c]));
      const situacao = [];
      for (const u of usuarios) {
        const c = porId.get(String(u.id));
        if (c) {
          const mudar = {};
          if (c.customAttributes !== claimsDe(u)) mudar.customAttributes = claimsDe(u);
          if (c.email !== emailDoLogin(u.usuario)) mudar.email = emailDoLogin(u.usuario);
          if (c.disabled) mudar.disableUser = false;
          if (Object.keys(mudar).length) await atualizarConta({ localId: String(u.id), ...mudar });
        }
        situacao.push({ id: String(u.id), migrado: !!c, criadoEm: c?.createdAt ? Number(c.createdAt) : null, ultimoLogin: c?.lastLoginAt ? Number(c.lastLoginAt) : null });
      }
      return res.status(200).json({ situacao });
    }

    return res.status(400).json({ erro: 'Ação desconhecida' });
  } catch (e) {
    return res.status(e.status && e.status < 500 ? 400 : 502).json({ erro: 'Falha no login seguro: ' + e.message });
  }
}
