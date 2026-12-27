// Rotina das turmas e calendário das famílias para o App Pais (só leitura).
//
// GET com o cabeçalho x-app-pais-token. O segredo fica no banco do App Pais;
// aqui fica só o resumo (SHA-256) dele, que não serve para entrar. Para trocar,
// gere outro lá e atualize o resumo aqui.
//
// Sai só o que já vai no calendário impresso das famílias: eventos de uso
// interno da equipe, nomes de alunos e de quem editou nunca saem.

import { createHash, timingSafeEqual } from 'node:crypto';
import { lerDocApp } from './_lib/google.js';

const RESUMO_DO_SEGREDO = 'faa62a3585c08aa70c971e44d14d589ce6824350ac0580459aa558be2f246f7b';

function autorizado(token) {
  const esperado = Buffer.from(RESUMO_DO_SEGREDO, 'hex');
  const recebido = createHash('sha256').update(String(token || '')).digest();
  return esperado.length === recebido.length && timingSafeEqual(esperado, recebido);
}

const pegar = (o, campos) => Object.fromEntries(campos.filter(c => o[c] !== undefined && o[c] !== null).map(c => [c, o[c]]));

export function montar({ mapa, unico, rotinas, turmas }) {
  const cals = Object.values(mapa || {}).filter(c => c && c.ano);
  if (!cals.length && unico && unico.ano) cals.push(unico);
  return {
    calendarios: cals.map(c => ({
      ano: Number(c.ano),
      eventos: (c.eventos || []).filter(e => e && !e.interno).map(e => pegar(e, ['id', 'tipo', 'descricao', 'data', 'dataInicio', 'dataFim'])),
      recorrentes: (c.recorrentes || []).filter(r => r && !r.interno).map(r => pegar(r, ['id', 'tipo', 'descricao', 'diaSemana', 'inicio', 'fim'])),
      bimestres: (c.bimestres || []).filter(Boolean).map(b => pegar(b, ['num', 'label', 'inicio', 'fim'])),
    })),
    turmas: (turmas || []).filter(Boolean).map(t => pegar(t, ['id', 'nome', 'fdId'])),
    rotinas: (rotinas || []).filter(Boolean).map(r => ({
      ...pegar(r, ['turmaId', 'tipo', 'ano']),
      itens: (r.itens || []).filter(Boolean).map(i => pegar(i, ['inicio', 'fim', 'horario', 'atividade'])),
    })),
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ erro: 'Método não permitido' });
  if (!autorizado(req.headers['x-app-pais-token'])) return res.status(401).json({ erro: 'Não autorizado' });
  try {
    const [mapa, unico, rotinas, turmas] = await Promise.all(
      ['calendariosEscolares', 'calendarioEscolar', 'rotinas', 'turmas'].map(lerDocApp));
    return res.status(200).json(montar({ mapa, unico, rotinas, turmas }));
  } catch (e) {
    console.error('app-pais:', e.message);
    return res.status(502).json({ erro: 'Não foi possível ler os dados agora' });
  }
}
