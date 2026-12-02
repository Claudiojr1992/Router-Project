// Clientes, contratos (com PDF), endereços, atividades e checklists
const db = require('../db');
const v = require('../validate');
const { HttpError } = require('../http');
const { requer, GESTAO, ESCRITORIO, INTERNOS } = require('../auth');
const { validarItens, garantirItem, salvarItensEndereco } = require('../itens');
const { VALOR } = require('./faturamento');
const { itemNovo } = require('../extras');
const { aplicarEtapa, garantirEtapa, parseData, validarData, clienteDoContrato } = require('../etapas');
const { aplicarPlano, parseNaRota, ajustarEquipes, parseEquipe, parseDia, MAX_EQUIPES, carregarRegras, validarRegras, recalcularPrevisao } = require('../plano');

const UF = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');

function clienteBody(b) {
  return [
    v.str(b.nome, 'o nome do cliente', { max: 120 }),
    v.str(b.razao_social, 'a razão social', { max: 200, opcional: true }),
    v.str(b.cnpj, 'o CNPJ', { max: 20, opcional: true }),
    v.str(b.segmento, 'o segmento', { max: 80, opcional: true }),
    v.str(b.contato_nome, 'o contato', { max: 120, opcional: true }),
    b.contato_email ? v.email(b.contato_email) : null,
    v.str(b.contato_fone, 'o telefone', { max: 30, opcional: true }),
    v.str(b.observacoes, 'as observações', { max: 2000, opcional: true }),
  ];
}

function contratoBody(b) {
  return [
    v.str(b.numero, 'o número do contrato', { max: 60 }),
    v.oneOf(b.tipo || 'principal', 'Tipo', ['principal', 'aditivo']),
    v.str(b.objeto, 'o objeto', { max: 500, opcional: true }),
    v.date(b.vigencia_inicio, 'A data de início'),
    v.date(b.vigencia_fim, 'A data de fim'),
    v.num(b.valor_camera, 'O valor por câmera', { min: 0, opcional: true }),
    v.num(b.valor_endereco, 'O valor por endereço', { min: 0, opcional: true }),
    v.oneOf(b.regra_cobranca || 'apos_validacao', 'Regra de cobrança', ['apos_validacao', 'apos_handover']),
    v.oneOf(b.status || 'ativo', 'Status', ['ativo', 'encerrado', 'suspenso']),
    b.empresa_id ? v.id(b.empresa_id, 'Empresa') : null,
    b.exige_patrimonio === true,
  ];
}

// Pessoas do relatório de entrega (analista projetista e quem elabora): só mexe quando o campo vem na requisição
async function gravarPessoasRelatorio(c, id, b) {
  for (const k of ['analista', 'elaborador']) {
    if (b[k] === undefined) continue;
    await c.query(`UPDATE contratos SET ${k} = $1 WHERE id = $2`, [v.str(b[k], k === 'analista' ? 'o analista projetista' : 'quem elabora o relatório', { max: 120, opcional: true }), id]);
  }
}
// Símbolo da empresa (aparece no relatório): PNG/JPG em data URL; '' ou null remove
function logoEmpresa(x) {
  if (x === undefined) return undefined;
  if (!x) return null;
  if (typeof x !== 'string' || !/^data:image\/(png|jpe?g);base64,/.test(x)) throw new HttpError(400, 'Logo: use uma imagem PNG ou JPG');
  if (x.length > 420000) throw new HttpError(400, 'Logo: imagem muito grande (máximo 300 KB)');
  return x;
}

function empresaBody(b) {
  return [
    v.str(b.nome, 'o nome da empresa', { min: 2, max: 120 }),
    v.str(b.cnpj, 'o CNPJ', { max: 20, opcional: true }),
    v.str(b.contato, 'o contato', { max: 120, opcional: true }),
    b.email ? v.email(b.email) : null,
    v.str(b.telefone, 'o telefone', { max: 30, opcional: true }),
  ];
}

// Sem coordenada e com logradouro/CEP: localiza pelo endereço logo depois de salvar (sem travar a resposta)
function localizarDepois(e) {
  if (e && e.lat == null && (e.logradouro || e.cep)) require('../geocodificar').geocodificarEndereco(e.id).catch(() => {});
  return e;
}

// Coordenadas: digitadas = "manual"; se o endereço mudou e a posição veio da localização automática, localiza de novo
async function ajustarGeo(c, r, antes) {
  if (r.lat != null && r.lon != null) {
    const mudouPos = !antes || +antes.lat !== +r.lat || +antes.lon !== +r.lon;
    const mudouEnd = antes && ['logradouro', 'cep', 'municipio', 'uf'].some((k) => (antes[k] || '') !== (r[k] || ''));
    if (mudouPos) await c.query(`UPDATE enderecos SET geo_fonte = 'manual' WHERE id = $1`, [r.id]);
    // o endereço mudou e as coordenadas ficaram iguais: a posição passa a seguir o endereço novo
    else if (mudouEnd) { await c.query(`UPDATE enderecos SET lat = NULL, lon = NULL, geo_fonte = NULL, geo_tentado_em = NULL WHERE id = $1`, [r.id]); r.lat = null; r.lon = null; }
  } else {
    await c.query(`UPDATE enderecos SET geo_fonte = NULL, geo_tentado_em = NULL WHERE id = $1`, [r.id]);
  }
}

function enderecoBody(b) {
  return [
    v.str(b.codigo, 'o código', { max: 40, opcional: true }),
    v.str(b.nome, 'o nome do endereço', { max: 160 }),
    v.str(b.logradouro, 'o logradouro', { max: 200, opcional: true }),
    v.str(b.bairro, 'o bairro', { max: 100, opcional: true }),
    v.str(b.cep, 'o CEP', { max: 10, opcional: true }),
    v.str(b.municipio, 'o município', { max: 100 }),
    v.oneOf(String(b.uf || '').toUpperCase(), 'UF', UF),
    v.num(b.lat, 'A latitude', { min: -90, max: 90, opcional: true }),
    v.num(b.lon, 'A longitude', { min: -180, max: 180, opcional: true }),
    v.int(b.cameras, 'O número de câmeras', { min: 0, max: 10000 }),
  ];
}

function atividadeBody(b) {
  const modo = v.oneOf(b.tempo_modo || 'fixo', 'Modo de tempo', ['fixo', 'por_camera', 'faixa']);
  let faixas = null;
  if (modo === 'faixa') {
    if (!Array.isArray(b.faixas) || !b.faixas.length || b.faixas.length > 10) throw new HttpError(400, 'Informe as faixas de tempo');
    faixas = b.faixas.map((f, i) => ({
      ate: f.ate === null || f.ate === '' || f.ate === undefined ? null : v.int(f.ate, `Faixa ${i + 1}`, { min: 1 }),
      dias: v.num(f.dias, `Dias da faixa ${i + 1}`, { min: 0, max: 60 }),
    }));
  }
  return [
    v.str(b.nome, 'o nome da atividade', { max: 120 }),
    v.str(b.curto, 'o nome curto', { max: 30, opcional: true }),
    v.str(b.etapa, 'a etapa', { max: 60, opcional: true }),
    v.str(b.funcao, 'a função', { max: 80, opcional: true }),
    modo,
    v.num(b.tempo_qtd ?? 0, 'O tempo', { min: 0, max: 1000 }),
    v.oneOf(b.tempo_unidade || 'dia', 'Unidade', ['hora', 'dia']),
    modo === 'por_camera' ? v.int(b.min_por_camera, 'Os minutos por câmera', { min: 1, max: 1440 }) : null,
    faixas ? JSON.stringify(faixas) : null,
    (b.tempo_impacto || (b.conta_rota === false ? 'nenhum' : 'soma')) !== 'nenhum',
    b.checklist_id ? v.id(b.checklist_id, 'Checklist') : null,
    v.str(b.evidencia, 'a evidência', { max: 300, opcional: true }),
    v.int(b.ordem ?? 0, 'A ordem', { min: 0, max: 1000 }),
    v.oneOf(b.tempo_impacto || (b.conta_rota === false ? 'nenhum' : 'soma'), 'Impacto no tempo', ['soma', 'paralelo', 'nenhum']),
    b.predecessora_id ? v.id(b.predecessora_id, 'Predecessora') : null,
    b.extra === true,
    b.extra === true && b.item_id ? v.id(b.item_id, 'Item faturado') : null,
  ];
}

// O item faturado da atividade extra precisa ser do mesmo contrato
async function conferirItem(c, contratoId, itemId) {
  if (!itemId) return;
  const ok = (await c.query(`SELECT 1 FROM contrato_itens WHERE id = $1 AND contrato_id = $2`, [itemId, contratoId])).rows.length;
  if (!ok) throw new HttpError(400, 'O item faturado precisa ser um item deste contrato');
}

// A predecessora precisa ser do mesmo contrato e não pode fechar um ciclo (A depende de B que depende de A)
async function conferirPredecessora(c, contratoId, atividadeId, predId) {
  if (!predId) return;
  if (atividadeId && predId === atividadeId) throw new HttpError(400, 'A atividade não pode depender dela mesma');
  const p = (await c.query(`SELECT id FROM atividades WHERE id = $1 AND contrato_id = $2 AND ativo`, [predId, contratoId])).rows[0];
  if (!p) throw new HttpError(400, 'A predecessora precisa ser uma atividade deste contrato');
  let atual = predId; const vistos = new Set();
  while (atual && !vistos.has(atual)) {
    if (atividadeId && atual === atividadeId) throw new HttpError(400, 'Essa predecessora cria um ciclo entre as atividades');
    vistos.add(atual);
    atual = (await c.query(`SELECT predecessora_id FROM atividades WHERE id = $1`, [atual])).rows[0]?.predecessora_id || null;
  }
}

// Atividades de um contrato: cada projeto tem as suas. Ao criar, escolhe-se de onde vêm:
//   'base'  = lista básica (coordenação, infra, instalação, configuração, validação, handover)
//   'nenhuma' = começa vazio
//   <id do contrato> = copia as atividades daquele projeto/contrato (só as escolhidas, se 'ids' vier)
// Atividade com o mesmo nome que já existe no contrato não é duplicada. Cria as tarefas nos endereços.
async function copiarPadrao(c, contrato, origem = 'base', ids = null) {
  if (origem === 'nenhuma') return 0;
  const antes = (await c.query(`SELECT count(*)::int AS n FROM atividades WHERE contrato_id = $1`, [contrato])).rows[0].n;
  if (origem !== 'base') {
    const de = v.id(origem, 'Projeto de origem');
    if (+de === +contrato) throw new HttpError(400, 'Escolha outro projeto para copiar');
    const so = Array.isArray(ids) && ids.length ? ids.map((x) => v.id(x, 'Atividade')) : null;
    await c.query(`INSERT INTO atividades (contrato_id, nome, curto, etapa, funcao, tempo_modo, tempo_qtd, tempo_unidade, min_por_camera, faixas, conta_rota, checklist_id, evidencia, ordem, tempo_impacto, extra)
                   SELECT $1, o.nome, o.curto, o.etapa, o.funcao, o.tempo_modo, o.tempo_qtd, o.tempo_unidade, o.min_por_camera, o.faixas, o.conta_rota, o.checklist_id, o.evidencia,
                          (SELECT COALESCE(max(ordem), 0) FROM atividades WHERE contrato_id = $1) + o.ordem, o.tempo_impacto, o.extra
                     FROM atividades o WHERE o.contrato_id = $2 AND o.ativo AND ($3::bigint[] IS NULL OR o.id = ANY($3::bigint[]))
                      AND NOT EXISTS (SELECT 1 FROM atividades x WHERE x.contrato_id = $1 AND x.ativo AND lower(x.nome) = lower(o.nome))
                    ORDER BY o.ordem`, [contrato, de, so]);
    await c.query(`UPDATE atividades n SET predecessora_id = np.id
                     FROM atividades o JOIN atividades op ON op.id = o.predecessora_id
                     JOIN atividades np ON np.contrato_id = $1 AND np.nome = op.nome AND np.ativo
                    WHERE o.contrato_id = $2 AND o.ativo AND n.contrato_id = $1 AND n.nome = o.nome AND n.predecessora_id IS NULL`, [contrato, de]);
  } else {
    const base = [['Coordenação e contato', 'Coordenação', 'Planejamento', 'Coordenador', 'fixo', 1, 'dia', false],
      ['Infraestrutura e cabos', 'Infra', 'Campo', 'Técnico de campo', 'fixo', 1, 'dia', true],
      ['Instalação de equipamentos', 'Instalação', 'Campo', 'Técnico de campo', 'fixo', 2, 'dia', true],
      ['Configuração do servidor e licença', 'Servidor', 'Configuração', 'Analista de configuração', 'fixo', 4, 'hora', true],
      ['Validação das imagens', 'Validação', 'Validação', 'Técnico de campo', 'fixo', 2, 'hora', true],
      ['Relatório de entrega e handover', 'Handover', 'Entrega', 'Administrativo', 'fixo', 1, 'dia', false]];
    for (const [i, a] of base.entries()) {
      await c.query(`INSERT INTO atividades (contrato_id, nome, curto, etapa, funcao, tempo_modo, tempo_qtd, tempo_unidade, conta_rota, ordem)
                     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10 WHERE NOT EXISTS (SELECT 1 FROM atividades x WHERE x.contrato_id = $1 AND x.ativo AND lower(x.nome) = lower($2))`,
        [contrato, ...a, antes + i + 1]);
    }
  }
  await c.query(`INSERT INTO tarefas (endereco_id, atividade_id) SELECT e.id, a.id FROM enderecos e JOIN atividades a ON a.contrato_id = e.contrato_id
                 WHERE e.contrato_id = $1 AND a.ativo AND NOT a.extra ON CONFLICT DO NOTHING`, [contrato]);
  return (await c.query(`SELECT count(*)::int AS n FROM atividades WHERE contrato_id = $1`, [contrato])).rows[0].n - antes;
}

// Preço, se é faturável e se controla patrimônio, por nome do item (vindos da tela do contrato)
async function gravarPrecos(c, contrato, lista) {
  if (!Array.isArray(lista)) return;
  for (const it of lista) {
    const nome = String((it && it.nome) || '').trim().replace(/\s+/g, ' ');
    if (!nome || it.valor_unitario === undefined && it.faturavel === undefined && it.controla_patrimonio === undefined) continue;
    const preco = it.valor_unitario === '' || it.valor_unitario == null ? null : v.num(String(it.valor_unitario).replace(',', '.'), `O valor de "${nome}"`, { min: 0 });
    await c.query(`UPDATE contrato_itens SET valor_unitario = $1, faturavel = $2, controla_patrimonio = $3, unidade = COALESCE(NULLIF($4, ''), unidade)
                    WHERE contrato_id = $5 AND lower(nome) = lower($6)`,
      [preco, it.faturavel === true || (it.faturavel === undefined && preco != null), it.controla_patrimonio === true, String(it.unidade || '').slice(0, 12), contrato, nome]);
  }
}

module.exports = (app) => {
  const leitura = requer(INTERNOS);
  const escrita = requer(ESCRITORIO);
  const gestao = requer(GESTAO);

  // ---------- Clientes ----------
  app.get('/api/clientes', leitura, async () => db.many(
    `SELECT c.id, c.nome, c.razao_social, c.cnpj, c.segmento, c.ativo,
            count(DISTINCT ct.id)::int AS contratos, count(e.id)::int AS enderecos, COALESCE(sum(e.cameras),0)::int AS cameras,
            count(e.id) FILTER (WHERE e.status = 'Concluída')::int AS concluidos
       FROM clientes c
       LEFT JOIN contratos ct ON ct.cliente_id = c.id
       LEFT JOIN enderecos e ON e.contrato_id = ct.id
      GROUP BY c.id ORDER BY c.nome`));

  // empresa responsável pelo projeto (logo do relatório quando o contrato não tem empresa própria)
  const empresaDoProjeto = (b) => (b.empresa_id === '' || b.empresa_id == null ? null : v.id(b.empresa_id, 'Empresa'));
  app.post('/api/clientes', escrita, async (req) => db.one(
    `INSERT INTO clientes (nome, razao_social, cnpj, segmento, contato_nome, contato_email, contato_fone, observacoes, empresa_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [...clienteBody(req.body), empresaDoProjeto(req.body || {})]));

  app.get('/api/clientes/:id', leitura, async (req) => {
    const id = v.id(req.params.id);
    const cliente = await db.one(`SELECT c.*, (SELECT nome FROM empresas em WHERE em.id = c.empresa_id) AS empresa FROM clientes c WHERE c.id = $1`, [id]);
    if (!cliente) throw new HttpError(404, 'Cliente não encontrado');
    cliente.contratos = await db.many(
      `SELECT ct.*, count(e.id)::int AS enderecos, COALESCE(sum(e.cameras),0)::int AS cameras,
              (SELECT count(*)::int FROM contrato_arquivos a WHERE a.contrato_id = ct.id) AS arquivos,
              (SELECT nome FROM empresas em WHERE em.id = ct.empresa_id) AS empresa
         FROM contratos ct LEFT JOIN enderecos e ON e.contrato_id = ct.id
        WHERE ct.cliente_id = $1 GROUP BY ct.id ORDER BY ct.tipo DESC, ct.id`, [id]);
    return cliente;
  });

  app.put('/api/clientes/:id', escrita, async (req) => {
    const r = await db.one(
      `UPDATE clientes SET nome=$1, razao_social=$2, cnpj=$3, segmento=$4, contato_nome=$5, contato_email=$6, contato_fone=$7, observacoes=$8,
              empresa_id = CASE WHEN $11 THEN $10::bigint ELSE empresa_id END
        WHERE id = $9 RETURNING *`, [...clienteBody(req.body), v.id(req.params.id), empresaDoProjeto(req.body || {}), Object.prototype.hasOwnProperty.call(req.body || {}, 'empresa_id')]);
    if (!r) throw new HttpError(404, 'Cliente não encontrado');
    return r;
  });

  // ---------- Exclusão do projeto inteiro ----------
  const RESUMO_EXCLUSAO = `SELECT cl.id, cl.nome,
      (SELECT count(*)::int FROM contratos ct WHERE ct.cliente_id = cl.id) AS contratos,
      (SELECT count(*)::int FROM enderecos e JOIN contratos ct ON ct.id = e.contrato_id WHERE ct.cliente_id = cl.id) AS enderecos,
      (SELECT count(*)::int FROM tarefas t JOIN enderecos e ON e.id = t.endereco_id JOIN contratos ct ON ct.id = e.contrato_id WHERE ct.cliente_id = cl.id) AS tarefas,
      (SELECT count(*)::int FROM evidencias ev JOIN tarefas t ON t.id = ev.tarefa_id JOIN enderecos e ON e.id = t.endereco_id JOIN contratos ct ON ct.id = e.contrato_id WHERE ct.cliente_id = cl.id) AS fotos,
      (SELECT count(*)::int FROM medicoes m JOIN contratos ct ON ct.id = m.contrato_id WHERE ct.cliente_id = cl.id) AS medicoes,
      (SELECT count(*)::int FROM medicoes m JOIN contratos ct ON ct.id = m.contrato_id WHERE ct.cliente_id = cl.id AND m.status IN ('nf_emitida','recebida')) AS faturadas,
      (SELECT count(*)::int FROM ativos a JOIN contratos ct ON ct.id = a.contrato_id WHERE ct.cliente_id = cl.id) AS ativos
    FROM clientes cl WHERE cl.id = $1`;
  app.get('/api/clientes/:id/exclusao', leitura, async (req) => {
    const r = await db.one(RESUMO_EXCLUSAO, [v.id(req.params.id)]);
    if (!r) throw new HttpError(404, 'Projeto não encontrado');
    return r;
  });
  // Apaga o cliente e tudo o que pende dele (contratos, endereços, atividades, fotos, ativos e medições). Exige digitar o nome.
  app.post('/api/clientes/:id/excluir', escrita, async (req) => db.tx(async (c) => {
    const id = v.id(req.params.id);
    const r = (await c.query(RESUMO_EXCLUSAO, [id])).rows[0];
    if (!r) throw new HttpError(404, 'Projeto não encontrado');
    const norm = (x) => String(x || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (norm(req.body.confirmacao) !== norm(r.nome)) throw new HttpError(400, 'Digite o nome do projeto exatamente como aparece para confirmar');
    if (r.faturadas && req.body.incluir_faturadas !== true) throw new HttpError(409, `Este projeto tem ${r.faturadas} medição(ões) com nota fiscal emitida ou recebida. Marque a opção para excluir mesmo assim.`);
    await c.query(`DELETE FROM mensagens WHERE endereco_id IN (SELECT e.id FROM enderecos e JOIN contratos ct ON ct.id = e.contrato_id WHERE ct.cliente_id = $1)`, [id]);
    await c.query(`DELETE FROM rota_config WHERE id ~ ('-c' || $1::text || '$')`, [id]);
    await c.query(`DELETE FROM clientes WHERE id = $1`, [id]);
    return { ok: true, excluido: r };
  }));

  // ---------- Empresas (executora ou parceira do contrato) ----------
  const EMP = `em.id, em.nome, em.cnpj, em.contato, em.email, em.telefone, em.ativo, em.criado_em, (em.logo IS NOT NULL) AS tem_logo`;
  app.get('/api/empresas', leitura, async () => db.many(
    `SELECT ${EMP}, (SELECT count(*)::int FROM contratos ct WHERE ct.empresa_id = em.id) AS contratos FROM empresas em ORDER BY em.ativo DESC, em.nome`));
  app.get('/api/empresas/:id/logo', leitura, async (req) => {
    const r = await db.one(`SELECT logo FROM empresas WHERE id = $1`, [v.id(req.params.id)]);
    if (!r) throw new HttpError(404, 'Empresa não encontrada');
    return { logo: r.logo };
  });
  app.post('/api/empresas', { limit: 1024 * 1024 }, escrita, async (req) => db.one(
    `INSERT INTO empresas AS em (nome, cnpj, contato, email, telefone, logo) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${EMP}`, [...empresaBody(req.body), logoEmpresa(req.body.logo) || null]));
  app.put('/api/empresas/:id', { limit: 1024 * 1024 }, escrita, async (req) => db.tx(async (c) => {
    const id = v.id(req.params.id);
    const r = (await c.query(`UPDATE empresas SET nome=$1, cnpj=$2, contato=$3, email=$4, telefone=$5, ativo=$6 WHERE id = $7 RETURNING id`,
      [...empresaBody(req.body), req.body.ativo !== false, id])).rows[0];
    if (!r) throw new HttpError(404, 'Empresa não encontrada');
    const logo = logoEmpresa(req.body.logo);
    if (logo !== undefined) await c.query(`UPDATE empresas SET logo = $1 WHERE id = $2`, [logo, id]);
    return (await c.query(`SELECT ${EMP} FROM empresas em WHERE em.id = $1`, [id])).rows[0];
  }));

  // ---------- Contratos ----------
  app.post('/api/clientes/:id/contratos', escrita, async (req) => db.tx(async (c) => {
    const ct = (await c.query(
      `INSERT INTO contratos (cliente_id, numero, tipo, objeto, vigencia_inicio, vigencia_fim, valor_camera, valor_endereco, regra_cobranca, status, empresa_id, exige_patrimonio)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`, [v.id(req.params.id), ...contratoBody(req.body)])).rows[0];
    const itens = validarItens(req.body.itens) || [];
    for (const it of itens) await garantirItem(c, ct.id, it.nome);
    await gravarPrecos(c, ct.id, req.body.itens);
    // atividades próprias do projeto: lista básica, cópia de outro projeto ou nenhuma (padrão: lista básica)
    const origem = req.body.atividades_origem != null ? String(req.body.atividades_origem) : req.body.atividades_padrao === false ? 'nenhuma' : 'base';
    await copiarPadrao(c, ct.id, origem);
    await gravarPessoasRelatorio(c, ct.id, req.body);
    return ct;
  }));

  app.put('/api/contratos/:id', escrita, async (req) => db.tx(async (c) => {
    const r = (await c.query(
      `UPDATE contratos SET numero=$1, tipo=$2, objeto=$3, vigencia_inicio=$4, vigencia_fim=$5, valor_camera=$6, valor_endereco=$7,
              regra_cobranca=$8, status=$9, empresa_id=$10, exige_patrimonio=$11 WHERE id = $12 RETURNING id`, [...contratoBody(req.body), v.id(req.params.id)])).rows[0];
    if (!r) throw new HttpError(404, 'Contrato não encontrado');
    await gravarPessoasRelatorio(c, r.id, req.body);
    return (await c.query(`SELECT * FROM contratos WHERE id = $1`, [r.id])).rows[0];
  }));

  // PDF do contrato: enviado em base64 dentro do JSON (até 10 MB)
  app.post('/api/contratos/:id/arquivos', { limit: 15 * 1024 * 1024 }, escrita, async (req) => {
    const nome = v.str(req.body.nome, 'o nome do arquivo', { max: 200 });
    const buf = Buffer.from(String(req.body.base64 || ''), 'base64');
    if (!buf.length) throw new HttpError(400, 'Arquivo vazio');
    if (buf.length > 10 * 1024 * 1024) throw new HttpError(413, 'O PDF precisa ter até 10 MB');
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new HttpError(400, 'Envie um arquivo PDF');
    return db.one(
      `INSERT INTO contrato_arquivos (contrato_id, nome, tamanho, conteudo, enviado_por) VALUES ($1,$2,$3,$4,$5)
       RETURNING id, nome, tamanho, criado_em`, [v.id(req.params.id), nome, buf.length, buf, req.user.id]);
  });

  app.get('/api/contratos/:id/arquivos', leitura, async (req) => db.many(
    `SELECT id, nome, tamanho, criado_em FROM contrato_arquivos WHERE contrato_id = $1 ORDER BY id DESC`, [v.id(req.params.id)]));

  app.get('/api/arquivos/:id', leitura, async (req, res) => {
    const a = await db.one(`SELECT nome, mime, conteudo FROM contrato_arquivos WHERE id = $1`, [v.id(req.params.id)]);
    if (!a) throw new HttpError(404, 'Arquivo não encontrado');
    res.writeHead(200, {
      'Content-Type': a.mime,
      'Content-Length': a.conteudo.length,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(a.nome)}`,
      'Cache-Control': 'private, no-store',
    });
    res.end(a.conteudo);
  });

  app.delete('/api/arquivos/:id', gestao, async (req) => {
    await db.query(`DELETE FROM contrato_arquivos WHERE id = $1`, [v.id(req.params.id)]);
    return { ok: true };
  });

  // ---------- Endereços ----------
  // Itens do projeto (catálogo de equipamentos do contrato)
  app.get('/api/contratos/:id/itens', leitura, async (req) => db.many(
    `SELECT ci.id, ci.nome, ci.unidade, ci.ordem, ci.faturavel, ci.valor_unitario::float AS valor_unitario, ci.controla_patrimonio,
            COALESCE(sum(ei.quantidade),0)::int AS total, count(ei.endereco_id)::int AS enderecos
       FROM contrato_itens ci LEFT JOIN endereco_itens ei ON ei.item_id = ci.id
      WHERE ci.contrato_id = $1 GROUP BY ci.id ORDER BY ci.ordem, ci.id`, [v.id(req.params.id)]));

  app.put('/api/contratos/:id/itens', escrita, async (req) => db.tx(async (c) => {
    const contrato = v.id(req.params.id);
    const lista = validarItens((req.body.itens || []).map((x) => ({ nome: x.nome, quantidade: 0 }))) || [];
    const manter = [];
    for (const [i, it] of lista.entries()) {
      const id = await garantirItem(c, contrato, it.nome);
      await c.query(`UPDATE contrato_itens SET ordem = $1 WHERE id = $2`, [i + 1, id]);
      manter.push(id);
    }
    await c.query(`DELETE FROM contrato_itens WHERE contrato_id = $1 AND NOT (id = ANY($2::bigint[]))`, [contrato, manter]);
    await gravarPrecos(c, contrato, req.body.itens);
    return { ok: true };
  }));

  app.get('/api/contratos/:id/enderecos', leitura, async (req) => db.many(
    `SELECT e.*, COALESCE((SELECT json_agg(json_build_object('item_id', ci.id, 'nome', ci.nome, 'quantidade', ei.quantidade) ORDER BY ci.ordem, ci.id)
                             FROM endereco_itens ei JOIN contrato_itens ci ON ci.id = ei.item_id WHERE ei.endereco_id = e.id), '[]') AS itens
              , et.nome AS etapa, et.data_inicio AS etapa_inicio, ${VALOR}::float AS valor,
              (SELECT count(*)::int FROM ativos a WHERE a.endereco_id = e.id AND a.status = 'instalado') AS ativos,
              (SELECT count(*)::int FROM tarefas t JOIN atividades at ON at.id = t.atividade_id AND at.ativo WHERE t.endereco_id = e.id) AS atv_total,
              (SELECT count(*)::int FROM tarefas t JOIN atividades at ON at.id = t.atividade_id AND at.ativo WHERE t.endereco_id = e.id AND t.status = 'concluida') AS atv_concluidas
       FROM enderecos e JOIN contratos ct ON ct.id = e.contrato_id LEFT JOIN etapas et ON et.id = e.etapa_id WHERE e.contrato_id = $1 ORDER BY e.uf, e.municipio, e.nome`, [v.id(req.params.id)]));

  // Etapas do cliente (cada uma com data de início; os endereços ligados a ela são atacados naquele mês)
  app.get('/api/clientes/:id/etapas', leitura, async (req) => db.many(
    `SELECT et.id, et.nome, et.data_inicio, et.ordem, count(e.id)::int AS enderecos, COALESCE(sum(e.cameras),0)::int AS cameras
       FROM etapas et LEFT JOIN enderecos e ON e.etapa_id = et.id
      WHERE et.cliente_id = $1 GROUP BY et.id ORDER BY et.data_inicio, et.ordem, et.id`, [v.id(req.params.id)]));

  app.put('/api/clientes/:id/etapas', escrita, async (req) => db.tx(async (c) => {
    const cli = v.id(req.params.id);
    const lista = req.body.etapas;
    if (!Array.isArray(lista) || lista.length > 60) throw new HttpError(400, 'Lista de etapas inválida');
    const manter = [];
    for (const [i, et] of lista.entries()) {
      const nome = v.str(et.nome, `o nome da etapa ${i + 1}`, { max: 60 });
      const data = validarData(parseData(et.data_inicio) || '', `Data de início da etapa ${i + 1}`);
      let id = et.id ? Number(et.id) : null;
      if (id) {
        const r = await c.query(`UPDATE etapas SET nome = $1, data_inicio = $2, ordem = $3 WHERE id = $4 AND cliente_id = $5 RETURNING id`, [nome, data, i + 1, id, cli]);
        if (!r.rowCount) id = null;
      }
      if (!id) id = await garantirEtapa(c, cli, nome, data);
      manter.push(id);
    }
    await c.query(`DELETE FROM etapas WHERE cliente_id = $1 AND NOT (id = ANY($2::bigint[]))`, [cli, manter]);
    return { ok: true };
  }));

  // Define a etapa de vários endereços de uma vez (null = tira da etapa)
  app.post('/api/enderecos/etapa', escrita, async (req) => db.tx(async (c) => {
    const ids = Array.isArray(req.body.endereco_ids) ? req.body.endereco_ids.map((x) => v.id(x, 'Endereço')) : [];
    if (!ids.length || ids.length > 5000) throw new HttpError(400, 'Selecione os endereços');
    const etapa = req.body.etapa_id ? v.id(req.body.etapa_id, 'Etapa') : null;
    if (etapa) {
      const r = await c.query(`SELECT count(*)::int AS n FROM enderecos e JOIN contratos ct ON ct.id = e.contrato_id
                                 JOIN etapas et ON et.cliente_id = ct.cliente_id AND et.id = $2 WHERE e.id = ANY($1)`, [ids, etapa]);
      if (r.rows[0].n !== ids.length) throw new HttpError(400, 'A etapa precisa ser do mesmo cliente dos endereços');
    }
    const r = await c.query(`UPDATE enderecos SET etapa_id = $1, atualizado_em = now() WHERE id = ANY($2)`, [etapa, ids]);
    return { ok: true, atualizados: r.rowCount };
  }));

  app.post('/api/contratos/:id/enderecos', escrita, async (req) => localizarDepois(await db.tx(async (c) => {
    const contrato = v.id(req.params.id);
    const e = (await c.query(
      `INSERT INTO enderecos (contrato_id, codigo, nome, logradouro, bairro, cep, municipio, uf, lat, lon, cameras)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, [contrato, ...enderecoBody(req.body)])).rows[0];
    await salvarItensEndereco(c, e.id, contrato, validarItens(req.body.itens), e.cameras);
    await aplicarEtapa(c, e.id, contrato, req.body);
    await aplicarPlano(c, e.id, req.body);
    await ajustarGeo(c, e, null);
    const cliE = await clienteDoContrato(c, contrato);
    await ajustarEquipes(c, cliE);
    await recalcularPrevisao(c, cliE, [e.id]);
    await c.query(`INSERT INTO tarefas (endereco_id, atividade_id) SELECT $1, id FROM atividades WHERE contrato_id = $2 AND ativo AND NOT extra
                   ON CONFLICT DO NOTHING`, [e.id, contrato]);
    // aplica as regras de distribuição do projeto ao endereço novo
    await c.query(`UPDATE tarefas t SET responsavel_id = r.pessoa_id FROM regras_distribuicao r
                    WHERE t.endereco_id = $1 AND r.contrato_id = $2 AND r.atividade_id = t.atividade_id AND r.pessoa_id IS NOT NULL`, [e.id, contrato]);
    return e;
  })));

  // Vários endereços de uma vez (lista colada do Excel)
  app.post('/api/contratos/:id/enderecos/lote', { limit: 4 * 1024 * 1024 }, escrita, async (req) => {
    const contrato = v.id(req.params.id);
    const lista = req.body.enderecos;
    if (!Array.isArray(lista) || !lista.length) throw new HttpError(400, 'Nenhum endereço na lista');
    if (lista.length > 3000) throw new HttpError(400, 'Envie no máximo 3.000 endereços por vez');
    const linhas = lista.map((b, i) => {
      try { return enderecoBody({ ...b, cameras: b.cameras === '' || b.cameras == null ? 0 : b.cameras }); } catch (e) { throw new HttpError(400, `Linha ${i + 1}: ${e.message}`); }
    });
    const itensL = lista.map((b, i) => validarItens(b.itens, `Linha ${i + 1}: `));
    return db.tx(async (c) => {
      const ok = (await c.query(`SELECT 1 FROM contratos WHERE id = $1`, [contrato])).rows.length;
      if (!ok) throw new HttpError(404, 'Contrato não encontrado');
      const ids = [];
      let atualizados = 0;
      const atualizar = req.body.atualizar === true;
      const aplicarEtapaLinha = async (eid, n) => {
        const L = lista[n];
        try {
          await aplicarEtapa(c, eid, contrato, { etapa: L.etapa, etapa_inicio: L.etapa_inicio, ...(L.ordem_etapa !== undefined ? { ordem_etapa: L.ordem_etapa } : {}) });
          await aplicarPlano(c, eid, { equipe: L.equipe, inicio_previsto: L.inicio_previsto, concluido_em: L.concluido_em, entrega_material: L.entrega_material, na_rota: L.na_rota, despacho_material: L.despacho_material, modo_logistico: L.modo_logistico });
        }
        catch (e) { throw new HttpError(e.status || 400, `Linha ${n + 1}: ${e.message}`); }
      };
      for (const [n, l] of linhas.entries()) {
        const its = itensL[n] && itensL[n].length ? itensL[n] : null;
        if (atualizar && l[0]) {
          const ex = await c.query(
            `UPDATE enderecos SET nome=$3, logradouro=$4, bairro=$5, cep=$6, municipio=$7, uf=$8, lat=$9, lon=$10, cameras=$11, atualizado_em=now()
              WHERE contrato_id = $1 AND codigo = $2 RETURNING id`, [contrato, ...l]);
          if (ex.rowCount) {
            atualizados += ex.rowCount;
            for (const row of ex.rows) { await salvarItensEndereco(c, row.id, contrato, its, l[10]); await aplicarEtapaLinha(row.id, n); }
            continue;
          }
        }
        const nid = (await c.query(
          `INSERT INTO enderecos (contrato_id, codigo, nome, logradouro, bairro, cep, municipio, uf, lat, lon, cameras)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [contrato, ...l])).rows[0].id;
        await salvarItensEndereco(c, nid, contrato, its, l[10]);
        await aplicarEtapaLinha(nid, n);
        ids.push(nid);
      }
      await c.query(`INSERT INTO tarefas (endereco_id, atividade_id) SELECT e.id, a.id FROM enderecos e JOIN atividades a ON a.contrato_id = e.contrato_id AND a.ativo AND NOT a.extra
                     WHERE e.id = ANY($1) ON CONFLICT DO NOTHING`, [ids]);
      await c.query(`UPDATE enderecos SET geo_fonte = 'manual' WHERE id = ANY($1) AND lat IS NOT NULL AND lon IS NOT NULL`, [ids]);
      await c.query(`UPDATE tarefas t SET responsavel_id = r.pessoa_id FROM regras_distribuicao r
                      WHERE t.endereco_id = ANY($1) AND r.contrato_id = $2 AND r.atividade_id = t.atividade_id AND r.pessoa_id IS NOT NULL`, [ids, contrato]);
      const cliL = await clienteDoContrato(c, contrato);
      await ajustarEquipes(c, cliL);
      await recalcularPrevisao(c, cliL);
      return { ok: true, criados: ids.length, atualizados };
    });
  });

  app.put('/api/enderecos/:id', escrita, async (req) => localizarDepois(await db.tx(async (c) => {
    const antes = (await c.query(`SELECT logradouro, cep, municipio, uf, lat, lon, geo_fonte FROM enderecos WHERE id = $1`, [v.id(req.params.id)])).rows[0];
    const r = (await c.query(
      `UPDATE enderecos SET codigo=$1, nome=$2, logradouro=$3, bairro=$4, cep=$5, municipio=$6, uf=$7, lat=$8, lon=$9, cameras=$10,
              atualizado_em = now() WHERE id = $11 RETURNING *`, [...enderecoBody(req.body), v.id(req.params.id)])).rows[0];
    if (!r) throw new HttpError(404, 'Endereço não encontrado');
    await salvarItensEndereco(c, r.id, r.contrato_id, validarItens(req.body.itens), r.cameras);
    await aplicarEtapa(c, r.id, r.contrato_id, req.body);
    await aplicarPlano(c, r.id, req.body);
    await ajustarGeo(c, r, antes);
    const cliE = await clienteDoContrato(c, r.contrato_id);
    await ajustarEquipes(c, cliE);
    await recalcularPrevisao(c, cliE, [r.id]);
    return (await c.query(`SELECT * FROM enderecos WHERE id = $1`, [r.id])).rows[0];
  })));

  // Quantidade de equipes do projeto (1 a 8). Ao diminuir, os endereços das equipes que saíram ficam sem equipe.
  app.put('/api/clientes/:id/equipes', escrita, async (req) => db.tx(async (c) => {
    const id = v.id(req.params.id);
    const n = req.body.equipes === null || req.body.equipes === '' ? null : v.int(req.body.equipes, 'A quantidade de equipes', { min: 1, max: MAX_EQUIPES });
    const r = await c.query(`UPDATE clientes SET equipes = $1 WHERE id = $2`, [n, id]);
    if (!r.rowCount) throw new HttpError(404, 'Cliente não encontrado');
    const sem = await c.query(`UPDATE enderecos e SET equipe = NULL FROM contratos ct WHERE ct.id = e.contrato_id AND ct.cliente_id = $1 AND e.equipe > $2`, [id, n || 0]);
    await recalcularPrevisao(c, id);
    return { ok: true, equipes: n, sem_equipe: sem.rowCount };
  }));

  // Regras de cada equipe: dias de trabalho, início e quantidade por dia de cada equipamento
  app.get('/api/clientes/:id/equipe-regras', leitura, async (req) => {
    const id = v.id(req.params.id);
    const cli = await db.one(`SELECT equipes FROM clientes WHERE id = $1`, [id]);
    if (!cli) throw new HttpError(404, 'Cliente não encontrado');
    const itens = await db.many(
      `SELECT ci.nome, min(ci.ordem) AS ordem, COALESCE(sum(ei.quantidade),0)::int AS total
         FROM contrato_itens ci JOIN contratos ct ON ct.id = ci.contrato_id LEFT JOIN endereco_itens ei ON ei.item_id = ci.id
        WHERE ct.cliente_id = $1 AND ct.status <> 'encerrado' GROUP BY ci.nome ORDER BY min(ci.ordem), ci.nome`, [id]);
    const regras = await db.tx((c) => carregarRegras(c, id));
    return { equipes: cli.equipes, itens, regras: [...regras].map(([equipe, r]) => ({ equipe, ...r })).sort((a, b) => a.equipe - b.equipe) };
  });

  app.put('/api/clientes/:id/equipe-regras', escrita, async (req) => db.tx(async (c) => {
    const id = v.id(req.params.id);
    if (!(await c.query(`SELECT 1 FROM clientes WHERE id = $1`, [id])).rows.length) throw new HttpError(404, 'Cliente não encontrado');
    const regras = validarRegras(req.body.regras);
    await c.query(`DELETE FROM equipe_regras WHERE cliente_id = $1`, [id]);
    for (const r of regras) {
      await c.query(`INSERT INTO equipe_regras (cliente_id, equipe, dias_semana, inicio, producao, min_dias) VALUES ($1,$2,$3::int[],$4,$5::jsonb,$6)`,
        [id, r.equipe, `{${r.dias_semana.join(',')}}`, r.inicio, JSON.stringify(r.producao), r.min_dias]);
    }
    await recalcularPrevisao(c, id);
    return { ok: true };
  }));

  // Altera vários endereços de uma vez: etapa, equipe e/ou início previsto (campo ausente = não mexe)
  app.post('/api/enderecos/lote-plano', escrita, async (req) => db.tx(async (c) => {
    const ids = Array.isArray(req.body.endereco_ids) ? req.body.endereco_ids.map((x) => v.id(x, 'Endereço')) : [];
    if (!ids.length || ids.length > 5000) throw new HttpError(400, 'Selecione os endereços');
    const clis = (await c.query(`SELECT DISTINCT ct.cliente_id FROM enderecos e JOIN contratos ct ON ct.id = e.contrato_id WHERE e.id = ANY($1)`, [ids])).rows;
    if (clis.length !== 1) throw new HttpError(400, 'Os endereços precisam ser do mesmo cliente');
    const cli = clis[0].cliente_id;
    if (req.body.etapa_id !== undefined) {
      const etapa = req.body.etapa_id ? v.id(req.body.etapa_id, 'Etapa') : null;
      if (etapa && !(await c.query(`SELECT 1 FROM etapas WHERE id = $1 AND cliente_id = $2`, [etapa, cli])).rows.length) throw new HttpError(400, 'Etapa não pertence a este cliente');
      await c.query(`UPDATE enderecos SET etapa_id = $1 WHERE id = ANY($2)`, [etapa, ids]);
    }
    const equipe = parseEquipe(req.body.equipe);
    if (equipe !== undefined) await c.query(`UPDATE enderecos SET equipe = $1 WHERE id = ANY($2)`, [equipe, ids]);
    const inicio = parseDia(req.body.inicio_previsto, 'Data de início');
    if (inicio !== undefined) await c.query(`UPDATE enderecos SET inicio_previsto = $1 WHERE id = ANY($2)`, [inicio, ids]);
    const naRota = parseNaRota(req.body.na_rota);
    if (naRota !== undefined) await c.query(`UPDATE enderecos SET na_rota = $1 WHERE id = ANY($2)`, [naRota, ids]);
    await c.query(`UPDATE enderecos SET atualizado_em = now() WHERE id = ANY($1)`, [ids]);
    await ajustarEquipes(c, cli);
    await recalcularPrevisao(c, cli, ids);
    return { ok: true, atualizados: ids.length };
  }));

  // Conclusão manual: { data: 'aaaa-mm-dd' } conclui (sai do Painel de rotas); { data: null } reabre (volta para a rota)
  app.post('/api/enderecos/:id/conclusao', escrita, async (req) => db.tx(async (c) => {
    const id = v.id(req.params.id);
    if (!(await c.query(`SELECT 1 FROM enderecos WHERE id = $1`, [id])).rows.length) throw new HttpError(404, 'Endereço não encontrado');
    await aplicarPlano(c, id, { concluido_em: req.body.data ?? '' });
    if (!req.body.data) await recalcularPrevisao(c, (await c.query(`SELECT ct.cliente_id FROM enderecos e JOIN contratos ct ON ct.id = e.contrato_id WHERE e.id = $1`, [id])).rows[0].cliente_id, [id]);
    return (await c.query(`SELECT id, status, concluido_em FROM enderecos WHERE id = $1`, [id])).rows[0];
  }));

  // Localiza agora pelo endereço (logradouro, município, CEP) e grava latitude/longitude
  app.post('/api/enderecos/:id/localizar', escrita, async (req) => {
    const r = await require('../geocodificar').geocodificarEndereco(v.id(req.params.id));
    if (!r.ok) throw new HttpError(400, r.erro);
    return r;
  });

  // Exclui vários endereços de uma vez (com tarefas, fotos e itens)
  app.post('/api/enderecos/excluir', gestao, async (req) => {
    const ids = Array.isArray(req.body.endereco_ids) ? req.body.endereco_ids.map((x) => v.id(x, 'Endereço')) : [];
    if (!ids.length || ids.length > 5000) throw new HttpError(400, 'Selecione os endereços');
    const r = await db.query(`DELETE FROM enderecos WHERE id = ANY($1)`, [ids]);
    return { ok: true, excluidos: r.rowCount };
  });

  app.delete('/api/enderecos/:id', gestao, async (req) => {
    await db.query(`DELETE FROM enderecos WHERE id = $1`, [v.id(req.params.id)]);
    return { ok: true };
  });

  // ---------- Atividades ----------
  app.get('/api/contratos/:id/atividades', leitura, async (req) => db.many(
    `SELECT a.*, ck.nome AS checklist_nome, (SELECT p.nome FROM atividades p WHERE p.id = a.predecessora_id) AS predecessora_nome,
            (SELECT ci.nome FROM contrato_itens ci WHERE ci.id = a.item_id) AS item_nome, (SELECT ci.valor_unitario FROM contrato_itens ci WHERE ci.id = a.item_id)::float AS item_valor,
            (SELECT count(*)::int FROM tarefas t WHERE t.atividade_id = a.id) AS tarefas,
            (SELECT count(*)::int FROM tarefas t WHERE t.atividade_id = a.id AND t.status = 'concluida') AS concluidas
       FROM atividades a LEFT JOIN checklists ck ON ck.id = a.checklist_id
      WHERE a.contrato_id = $1 AND a.ativo ORDER BY a.ordem, a.id`, [v.id(req.params.id)]));

  app.post('/api/contratos/:id/atividades', gestao, async (req) => db.tx(async (c) => {
    const contrato = v.id(req.params.id);
    const corpo = atividadeBody(req.body);
    if (corpo[15] && !corpo[16] && req.body.item_novo) corpo[16] = await itemNovo(c, contrato, req.body.item_novo);
    await conferirPredecessora(c, contrato, null, corpo[14]);
    await conferirItem(c, contrato, corpo[16]);
    const a = (await c.query(
      `INSERT INTO atividades (contrato_id, nome, curto, etapa, funcao, tempo_modo, tempo_qtd, tempo_unidade, min_por_camera, faixas,
                               conta_rota, checklist_id, evidencia, ordem, tempo_impacto, predecessora_id, extra, item_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`, [contrato, ...corpo])).rows[0];
    // atividade padrão entra em todos os endereços; a extra só quando alguém a inclui num endereço
    if (!a.extra) await c.query(`INSERT INTO tarefas (endereco_id, atividade_id) SELECT id, $1 FROM enderecos WHERE contrato_id = $2
                   ON CONFLICT DO NOTHING`, [a.id, contrato]);
    return a;
  }));

  // Lista básica para um contrato sem atividades
  app.post('/api/contratos/:id/atividades/padrao', gestao, async (req) => db.tx(async (c) => {
    const contrato = v.id(req.params.id);
    const tem = (await c.query(`SELECT count(*)::int AS n FROM atividades WHERE contrato_id = $1 AND ativo`, [contrato])).rows[0].n;
    if (tem) throw new HttpError(400, 'Este contrato já tem atividades');
    await copiarPadrao(c, contrato, 'base');
    return { ok: true };
  }));

  // Traz atividades de outro projeto (todas ou as escolhidas); as que já existem com o mesmo nome ficam como estão
  app.post('/api/contratos/:id/atividades/copiar', gestao, async (req) => db.tx(async (c) => {
    const contrato = v.id(req.params.id);
    const n = await copiarPadrao(c, contrato, v.id(req.body.origem, 'Projeto de origem'), req.body.ids);
    return { ok: true, copiadas: n };
  }));

  // Projetos/contratos com as suas atividades, para escolher de onde copiar
  app.get('/api/atividades/origens', leitura, async () => db.many(
    `SELECT ct.id AS contrato_id, ct.numero, cl.id AS cliente_id, cl.nome AS cliente,
            COALESCE(json_agg(json_build_object('id', a.id, 'nome', a.nome, 'extra', a.extra) ORDER BY a.ordem) FILTER (WHERE a.id IS NOT NULL), '[]') AS atividades
       FROM contratos ct JOIN clientes cl ON cl.id = ct.cliente_id LEFT JOIN atividades a ON a.contrato_id = ct.id AND a.ativo
      GROUP BY ct.id, cl.id ORDER BY cl.nome, ct.id`));

  // Preparação do projeto (guia na tela do cliente): o que já está pronto em cada contrato
  app.get('/api/contratos/:id/preparacao', leitura, async (req) => db.one(
    `SELECT (SELECT count(*)::int FROM atividades a WHERE a.contrato_id = $1 AND a.ativo AND NOT a.extra) AS atividades,
            count(t.id)::int AS tarefas,
            count(t.id) FILTER (WHERE t.responsavel_id IS NULL AND t.status <> 'concluida')::int AS sem_responsavel
       FROM enderecos e LEFT JOIN tarefas t ON t.endereco_id = e.id WHERE e.contrato_id = $1`, [v.id(req.params.id)]));

  app.put('/api/atividades/:id', gestao, async (req) => db.tx(async (c) => {
    const id = v.id(req.params.id);
    const atual = (await c.query(`SELECT contrato_id, extra FROM atividades WHERE id = $1`, [id])).rows[0];
    if (!atual) throw new HttpError(404, 'Atividade não encontrada');
    const corpo = atividadeBody(req.body);
    if (corpo[15] && !corpo[16] && req.body.item_novo) corpo[16] = await itemNovo(c, atual.contrato_id, req.body.item_novo);
    await conferirPredecessora(c, atual.contrato_id, id, corpo[14]);
    await conferirItem(c, atual.contrato_id, corpo[16]);
    const a = (await c.query(
      `UPDATE atividades SET nome=$1, curto=$2, etapa=$3, funcao=$4, tempo_modo=$5, tempo_qtd=$6, tempo_unidade=$7, min_por_camera=$8,
              faixas=$9::jsonb, conta_rota=$10, checklist_id=$11, evidencia=$12, ordem=$13, tempo_impacto=$14, predecessora_id=$15,
              extra=$16, item_id=$17 WHERE id = $18 RETURNING *`,
      [...corpo, id])).rows[0];
    if (atual.extra && !a.extra) {
      // virou padrão: entra em todos os endereços (as que já existiam como extra continuam com quantidade e motivo)
      await c.query(`INSERT INTO tarefas (endereco_id, atividade_id) SELECT id, $1 FROM enderecos WHERE contrato_id = $2 ON CONFLICT DO NOTHING`, [id, atual.contrato_id]);
    } else if (!atual.extra && a.extra) {
      // virou extra: sai dos endereços onde ainda não foi mexida (sem responsável, sem andamento, checklist ou foto)
      await c.query(`DELETE FROM tarefas t WHERE t.atividade_id = $1 AND NOT t.extra AND t.status = 'a_fazer' AND t.responsavel_id IS NULL
                       AND NOT EXISTS (SELECT 1 FROM checklist_respostas r WHERE r.tarefa_id = t.id)
                       AND NOT EXISTS (SELECT 1 FROM evidencias ev WHERE ev.tarefa_id = t.id)`, [id]);
      await c.query(`UPDATE tarefas SET extra = true, solicitado_em = COALESCE(solicitado_em, now()) WHERE atividade_id = $1`, [id]);
    }
    return a;
  }));

  app.delete('/api/atividades/:id', gestao, async (req) => {
    await db.query(`UPDATE atividades SET ativo = false WHERE id = $1`, [v.id(req.params.id)]);
    return { ok: true };
  });

  // ---------- Checklists ----------
  app.get('/api/checklists', leitura, async () => {
    const lista = await db.many(`SELECT * FROM checklists ORDER BY nome`);
    const itens = await db.many(`SELECT * FROM checklist_itens ORDER BY checklist_id, ordem, id`);
    for (const c of lista) c.itens = itens.filter((i) => i.checklist_id === c.id);
    return lista;
  });

  const salvarChecklist = async (c, id, b) => {
    if (!Array.isArray(b.itens) || !b.itens.length || b.itens.length > 100) throw new HttpError(400, 'Inclua os itens do checklist');
    await c.query(`DELETE FROM checklist_itens WHERE checklist_id = $1`, [id]);
    for (const [i, it] of b.itens.entries()) {
      await c.query(`INSERT INTO checklist_itens (checklist_id, ordem, texto, tipo_resposta, obrigatorio) VALUES ($1,$2,$3,$4,$5)`, [
        id, i + 1, v.str(it.texto, `o item ${i + 1}`, { max: 300 }),
        v.oneOf(it.tipo_resposta || 'check', 'Tipo de resposta', ['check', 'foto', 'texto', 'numero']), it.obrigatorio !== false]);
    }
  };

  app.post('/api/checklists', gestao, async (req) => db.tx(async (c) => {
    const ck = (await c.query(`INSERT INTO checklists (nome, descricao) VALUES ($1,$2) RETURNING *`, [
      v.str(req.body.nome, 'o nome do checklist', { max: 120 }), v.str(req.body.descricao, 'a descrição', { max: 500, opcional: true })])).rows[0];
    await salvarChecklist(c, ck.id, req.body);
    return ck;
  }));

  app.put('/api/checklists/:id', gestao, async (req) => db.tx(async (c) => {
    const id = v.id(req.params.id);
    const r = await c.query(`UPDATE checklists SET nome=$1, descricao=$2 WHERE id=$3 RETURNING *`, [
      v.str(req.body.nome, 'o nome do checklist', { max: 120 }), v.str(req.body.descricao, 'a descrição', { max: 500, opcional: true }), id]);
    if (!r.rows.length) throw new HttpError(404, 'Checklist não encontrado');
    await salvarChecklist(c, id, req.body);
    return r.rows[0];
  }));
};
