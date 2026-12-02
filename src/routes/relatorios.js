// Relatórios: modelo por checklist, prévia, assinatura do cliente por link e download das evidências (.zip)
const crypto = require('crypto');
const db = require('../db');
const v = require('../validate');
const config = require('../config');
const { HttpError } = require('../http');
const { requer, GESTAO, ESCRITORIO, INTERNOS } = require('../auth');
const { gerarRelatorio, carregar, desenhar, normalizarModelo, MODELO_PADRAO, VARIAVEIS, TIPOS } = require('../relatorio');
const { criarZip, nomeArquivo } = require('../zip');

const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const DIAS_LINK = 30;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function pdf(res, r, baixar) {
  res.writeHead(200, {
    'Content-Type': 'application/pdf', 'Content-Length': r.bytes.length, 'Cache-Control': 'private, no-store',
    'Content-Disposition': `${baixar ? 'attachment' : 'inline'}; filename="${r.nome}"; filename*=UTF-8''${encodeURIComponent(r.nome)}`,
  });
  res.end(r.bytes);
}
function zip(res, buf, nome) {
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': buf.length, 'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename="${nome}"; filename*=UTF-8''${encodeURIComponent(nome)}` });
  res.end(buf);
}

// Dados de exemplo para a prévia do modelo
function exemplo(modelo, empresa) {
  const agora = Date.now();
  return {
    t: { atividade: 'Instalação de câmeras', endereco: 'Agência Centro', codigo: '001', municipio: 'Belém', uf: 'PA', logradouro: 'Av. Presidente Vargas, 251',
      bairro: 'Campina', cep: '66010-000', cliente: 'Cliente de exemplo', contrato: '001/2026', empresa, responsavel: 'Técnico de exemplo', status: 'concluida',
      realizada_inicio: new Date(agora - 26 * 3600e3).toISOString(), realizada_fim: new Date(agora - 2 * 3600e3).toISOString(), cameras: 12,
      prevista_inicio: null, prevista_fim: null, checklist_id: 1, checklist: 'Checklist de instalação', evidencia: null, modelo,
      analista: 'Analista de exemplo', elaborador: 'Coordenação de exemplo',
      equipamentos: [{ item_id: 1, nome: 'Câmera', quantidade: 2 }, { item_id: 2, nome: 'Servidor / NVR', quantidade: 1 }],
      ativos: [{ item_id: 1, ip: '10.30.6.22', patrimonio: 'PAT-0001', numero_serie: 'BE05F24PAJE02D5', fabricante: 'Dahua', modelo: 'SD5A432GB-HNR', status: 'instalado' },
        { item_id: 1, ip: '10.30.6.23', patrimonio: null, numero_serie: '4E02960PAG20A04', fabricante: 'Dahua', modelo: 'HDBW5431EN', status: 'instalado' },
        { item_id: 2, ip: '10.30.6.21', patrimonio: null, numero_serie: 'AM07ECFPAJ27A5D', fabricante: 'Dahua', modelo: 'NVR5216-16P-EI', status: 'instalado' }],
      monitoramento: [{ hostname: 'AG001-NVR01', ip: '10.30.6.21', tipo: 'nvr', status: 'enviado', enviado_em: new Date(agora - 3600e3).toISOString() }] },
    itens: [
      { texto: 'Câmeras fixadas e alinhadas', tipo_resposta: 'check', obrigatorio: true, ok: true, usuario: 'Técnico de exemplo', criado_em: new Date(agora - 5 * 3600e3).toISOString() },
      { texto: 'Foto de cada câmera instalada', tipo_resposta: 'foto', obrigatorio: true, fotos: 12 },
      { texto: 'Número de série do servidor', tipo_resposta: 'texto', obrigatorio: false, ok: true, valor: 'SN-123456' },
    ],
    fotos: [], eventos: [{ tipo: 'comentario', detalhe: 'Instalação concluída sem pendências.', criado_em: new Date(agora - 2 * 3600e3).toISOString(), usuario: 'Técnico de exemplo' }],
    assinatura: null,
  };
}

// Página pública de assinatura
function paginaAssinatura(info, token) {
  const assinado = !!info.assinado_em;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Assinar relatório · ${esc(info.cliente)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600&family=Barlow+Condensed:wght@600;700&display=swap">
<link rel="stylesheet" href="/css/app.css">
<style>
body{background:var(--bg)} .as{max-width:880px;margin:0 auto;padding:24px 16px 48px;display:flex;flex-direction:column;gap:16px}
.as h1{font-size:clamp(1.6rem,4vw,2.2rem)} .as .card{padding:18px} .as iframe{width:100%;height:min(70vh,760px);border:1px solid var(--line);border-radius:10px;background:#fff}
.pad{position:relative;border:1.5px dashed var(--line);border-radius:10px;background:#fff;touch-action:none} .pad canvas{display:block;width:100%;height:190px;cursor:crosshair}
.pad span{position:absolute;left:14px;bottom:10px;color:#9aa;font-size:.85rem;pointer-events:none} .ok{color:var(--ok);font-weight:700}
.grid3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px} @media(max-width:640px){.grid3{grid-template-columns:1fr}}
</style></head><body><main class="as">
<div class="row" style="justify-content:space-between">${'<span class="logo" style="color:var(--ink)"><span class="mark"><svg viewBox="0 0 24 24" fill="none" stroke="#0B3B36" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="18" r="2.2"/><circle cx="19" cy="6" r="2.2"/><path d="M7 17c5 0 3-10 10-10"/></svg></span><span>Rout<b>Project</b></span></span>'}
<span class="muted" style="font-size:.9rem">${esc(info.empresa || '')}</span></div>
<div><h1>Relatório para assinatura</h1><p class="muted" style="margin:6px 0 0">${esc(info.atividade)} · ${esc(info.endereco)} · ${esc(info.municipio)}/${esc(info.uf)} · ${esc(info.cliente)}</p></div>
<iframe src="/assinar/${esc(token)}/relatorio.pdf" title="Relatório"></iframe>
<p style="margin:-6px 0 0"><a href="/assinar/${esc(token)}/relatorio.pdf?baixar=1">Baixar o relatório (PDF)</a></p>
<div class="card" id="box">${assinado
    ? `<p class="ok" style="margin:0">Relatório assinado por ${esc(info.nome)} em ${new Date(info.assinado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}.</p><p class="muted" style="margin:6px 0 0">O PDF acima já contém a assinatura.</p>`
    : `<h2 style="font-size:1.3rem;margin-bottom:10px">Assinar</h2>
  <div class="alert err" hidden id="err"></div>
  <div class="grid3"><div class="field"><label for="n">Nome completo<span class="req">*</span></label><input class="input" id="n" autocomplete="name" required></div>
  <div class="field"><label for="d">CPF ou documento</label><input class="input" id="d"></div>
  <div class="field"><label for="c">Cargo / função</label><input class="input" id="c"></div></div>
  <div class="field"><label>Assinatura<span class="req">*</span></label><div class="pad"><canvas id="cv" aria-label="Área para assinar com o dedo ou o mouse"></canvas><span id="ph">Assine aqui com o dedo ou o mouse</span></div>
  <button class="btn sm" type="button" id="lp" style="align-self:flex-start;margin-top:6px">Limpar assinatura</button></div>
  <label class="check"><input type="checkbox" id="ac"> Li o relatório e confirmo as informações.</label>
  <button class="btn primary" type="button" id="go">Assinar relatório</button>`}</div>
<p class="muted" style="font-size:.8rem;text-align:center">A assinatura registra nome, data, hora e endereço de rede de quem assinou.</p>
</main>
${assinado ? '' : `<script>
const cv=document.getElementById('cv'),ctx=cv.getContext('2d');let des=false,tem=false,ult=null;
function tam(){const r=cv.getBoundingClientRect(),k=window.devicePixelRatio||1;const img=tem?cv.toDataURL():null;cv.width=r.width*k;cv.height=r.height*k;ctx.scale(k,k);ctx.lineWidth=2.2;ctx.lineCap='round';ctx.lineJoin='round';ctx.strokeStyle='#14211F';if(img){const i=new Image();i.onload=()=>ctx.drawImage(i,0,0,r.width,r.height);i.src=img}}
tam();addEventListener('resize',tam);
const pt=e=>{const r=cv.getBoundingClientRect();return[e.clientX-r.left,e.clientY-r.top]};
cv.addEventListener('pointerdown',e=>{des=true;ult=pt(e);cv.setPointerCapture(e.pointerId)});
cv.addEventListener('pointermove',e=>{if(!des)return;const p=pt(e);ctx.beginPath();ctx.moveTo(ult[0],ult[1]);ctx.lineTo(p[0],p[1]);ctx.stroke();ult=p;if(!tem){tem=true;document.getElementById('ph').hidden=true}});
['pointerup','pointercancel'].forEach(t=>cv.addEventListener(t,()=>des=false));
document.getElementById('lp').onclick=()=>{ctx.clearRect(0,0,cv.width,cv.height);tem=false;document.getElementById('ph').hidden=false};
document.getElementById('go').onclick=async()=>{const err=document.getElementById('err');err.hidden=true;
  const nome=document.getElementById('n').value.trim();
  const falta=!nome?'Informe o nome completo.':!tem?'Faça a assinatura no quadro.':!document.getElementById('ac').checked?'Confirme que leu o relatório.':'';
  if(falta){err.textContent=falta;err.hidden=false;return}
  const b=document.getElementById('go');b.disabled=true;b.textContent='Assinando…';
  try{const r=await fetch('/api/assinar/${encodeURIComponent(token)}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({nome,documento:document.getElementById('d').value,cargo:document.getElementById('c').value,imagem:cv.toDataURL('image/png')})});
    const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.erro||'Não foi possível assinar');location.reload()}
  catch(e){err.textContent=e.message;err.hidden=false;b.disabled=false;b.textContent='Assinar relatório'}};
</script>`}</body></html>`;
}

async function porToken(token) {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(String(token || ''))) throw new HttpError(404, 'Link inválido');
  const a = await db.one(
    `SELECT ra.id, ra.tarefa_id, ra.expira_em, ra.nome, ra.assinado_em,
            a.nome AS atividade, e.nome AS endereco, e.municipio, e.uf, cl.nome AS cliente, emp.nome AS empresa
       FROM relatorio_assinaturas ra JOIN tarefas t ON t.id = ra.tarefa_id JOIN atividades a ON a.id = t.atividade_id
       JOIN enderecos e ON e.id = t.endereco_id JOIN contratos ct ON ct.id = e.contrato_id JOIN clientes cl ON cl.id = ct.cliente_id
       LEFT JOIN empresas emp ON emp.id = ct.empresa_id
      WHERE ra.token_hash = $1`, [hash(token)]);
  if (!a) throw new HttpError(404, 'Link de assinatura não encontrado');
  if (!a.assinado_em && new Date(a.expira_em) < new Date()) throw new HttpError(410, 'Este link de assinatura expirou. Peça um novo link.');
  return a;
}

// Fotos de uma lista de tarefas para o .zip
async function arquivosDeFotos(tarefaIds, pastaPorTarefa) {
  const fotos = await db.many(
    `SELECT ev.id, ev.tarefa_id, ev.mime, ev.conteudo, ev.legenda, ev.tirada_em, ev.criado_em, i.texto AS item
       FROM evidencias ev LEFT JOIN checklist_itens i ON i.id = ev.item_id
      WHERE ev.tarefa_id = ANY($1) ORDER BY ev.tarefa_id, ev.item_id NULLS LAST, ev.criado_em`, [tarefaIds]);
  return fotos.map((f, i) => {
    const quando = new Date(f.tirada_em || f.criado_em);
    const ext = f.mime === 'image/png' ? 'png' : f.mime === 'image/webp' ? 'webp' : 'jpg';
    const dia = quando.toISOString().slice(0, 10);
    return { nome: `${pastaPorTarefa(f.tarefa_id)}${String(i + 1).padStart(3, '0')}_${nomeArquivo(f.item || f.legenda || 'foto_geral', 50)}_${dia}.${ext}`, dados: f.conteudo, data: quando };
  });
}

module.exports = (app) => {
  const leitura = requer(INTERNOS);
  const escritorio = requer(ESCRITORIO);
  const gestao = requer(GESTAO);

  // ---------- Modelos de relatório (tela Relatórios) ----------
  const corpoModelo = (b) => {
    let m;
    try { m = normalizarModelo(b.modelo || {}); } catch (e) { throw new HttpError(400, e.message); }
    return { nome: v.str(b.nome, 'o nome do modelo', { max: 120 }), descricao: v.str(b.descricao, 'a descrição', { max: 500, opcional: true }), modelo: m, padrao: b.padrao === true };
  };
  async function ligarChecklists(c, id, ids) {
    if (!Array.isArray(ids)) return;
    const lista = ids.map((x) => v.id(x, 'Checklist'));
    await c.query(`UPDATE checklists SET modelo_id = NULL WHERE modelo_id = $1 AND NOT (id = ANY($2::bigint[]))`, [id, lista]);
    if (lista.length) await c.query(`UPDATE checklists SET modelo_id = $1 WHERE id = ANY($2::bigint[])`, [id, lista]);
  }
  async function marcarPadrao(c, id, padrao) {
    if (padrao) await c.query(`UPDATE relatorio_modelos SET padrao = false WHERE padrao AND id <> $1`, [id]);
    await c.query(`UPDATE relatorio_modelos SET padrao = $1 WHERE id = $2`, [padrao, id]);
  }

  app.get('/api/relatorio-modelos', leitura, async () => db.many(
    `SELECT rm.id, rm.nome, rm.descricao, rm.padrao, rm.atualizado_em,
            COALESCE((SELECT json_agg(json_build_object('id', c.id, 'nome', c.nome) ORDER BY c.nome) FROM checklists c WHERE c.modelo_id = rm.id), '[]') AS checklists
       FROM relatorio_modelos rm ORDER BY rm.padrao DESC, rm.nome`));

  // Dados para montar a tela: modelo padrão, variáveis, tipos de seção, checklists (com os itens de foto) e atividades para a prévia
  app.get('/api/relatorio-modelos/meta', leitura, async () => {
    const [cks, itens, tarefas] = await Promise.all([
      db.many(`SELECT id, nome, modelo_id FROM checklists ORDER BY nome`),
      db.many(`SELECT checklist_id, texto, tipo_resposta FROM checklist_itens ORDER BY checklist_id, ordem, id`),
      db.many(`SELECT t.id, a.nome AS atividade, e.nome AS endereco, e.municipio, e.uf, a.checklist_id,
                      (SELECT count(*)::int FROM evidencias ev WHERE ev.tarefa_id = t.id) AS fotos
                 FROM tarefas t JOIN atividades a ON a.id = t.atividade_id AND a.ativo JOIN enderecos e ON e.id = t.endereco_id
                WHERE EXISTS (SELECT 1 FROM evidencias ev WHERE ev.tarefa_id = t.id) OR t.status = 'concluida'
                ORDER BY (SELECT count(*) FROM evidencias ev WHERE ev.tarefa_id = t.id) DESC, t.atualizado_em DESC LIMIT 40`),
    ]);
    for (const c of cks) c.itens = itens.filter((i) => i.checklist_id === c.id).map((i) => ({ texto: i.texto, tipo: i.tipo_resposta }));
    return { padrao: MODELO_PADRAO, variaveis: VARIAVEIS, tipos: TIPOS, checklists: cks, tarefas };
  });

  app.get('/api/relatorio-modelos/:id', leitura, async (req) => {
    const r = await db.one(`SELECT id, nome, descricao, padrao, modelo, atualizado_em FROM relatorio_modelos WHERE id = $1`, [v.id(req.params.id)]);
    if (!r) throw new HttpError(404, 'Modelo não encontrado');
    r.modelo = normalizarModelo(typeof r.modelo === 'string' ? JSON.parse(r.modelo) : r.modelo);
    r.checklist_ids = (await db.many(`SELECT id FROM checklists WHERE modelo_id = $1`, [r.id])).map((x) => x.id);
    return r;
  });

  app.post('/api/relatorio-modelos', { limit: 1024 * 1024 }, gestao, async (req) => db.tx(async (c) => {
    const b = corpoModelo(req.body);
    const r = (await c.query(`INSERT INTO relatorio_modelos (nome, descricao, modelo) VALUES ($1,$2,$3::jsonb) RETURNING id, nome`, [b.nome, b.descricao, JSON.stringify(b.modelo)])).rows[0];
    await marcarPadrao(c, r.id, b.padrao);
    await ligarChecklists(c, r.id, req.body.checklist_ids);
    return r;
  }));

  app.put('/api/relatorio-modelos/:id', { limit: 1024 * 1024 }, gestao, async (req) => db.tx(async (c) => {
    const id = v.id(req.params.id);
    const b = corpoModelo(req.body);
    const r = (await c.query(`UPDATE relatorio_modelos SET nome = $1, descricao = $2, modelo = $3::jsonb, atualizado_em = now() WHERE id = $4 RETURNING id, nome`,
      [b.nome, b.descricao, JSON.stringify(b.modelo), id])).rows[0];
    if (!r) throw new HttpError(404, 'Modelo não encontrado');
    await marcarPadrao(c, id, b.padrao);
    await ligarChecklists(c, id, req.body.checklist_ids);
    return r;
  }));

  app.delete('/api/relatorio-modelos/:id', gestao, async (req) => {
    const r = await db.query(`DELETE FROM relatorio_modelos WHERE id = $1`, [v.id(req.params.id)]);
    if (!r.rowCount) throw new HttpError(404, 'Modelo não encontrado');
    return { ok: true };
  });

  // Normaliza um modelo importado de arquivo (a tela recebe o formato completo, com a estrutura)
  app.post('/api/relatorio-modelos/normalizar', { limit: 1024 * 1024 }, leitura, async (req) => {
    try { return { modelo: normalizarModelo(req.body.modelo || {}) }; } catch (e) { throw new HttpError(400, e.message); }
  });

  // Prévia do PDF: com uma atividade real (tarefa_id) ou com dados de exemplo; não grava nada
  app.post('/api/relatorio-modelos/previa', { limit: 1024 * 1024 }, leitura, async (req, res) => {
    let m;
    try { m = normalizarModelo(req.body.modelo || {}); } catch (e) { throw new HttpError(400, e.message); }
    let dados = null;
    if (req.body.tarefa_id) { dados = await carregar(v.id(req.body.tarefa_id, 'Atividade')); if (dados) dados.t.modelo = m; }
    const r = await desenhar(dados || exemplo(m, ''));
    pdf(res, { ...r, nome: 'Previa_relatorio.pdf' }, false);
  });

  // ---------- Modelo do relatório (por checklist, compatibilidade) ----------
  app.get('/api/checklists/:id/relatorio', leitura, async (req) => {
    const r = await db.one(`SELECT COALESCE((SELECT rm.modelo FROM relatorio_modelos rm WHERE rm.id = c.modelo_id), c.relatorio) AS relatorio FROM checklists c WHERE c.id = $1`, [v.id(req.params.id)]);
    if (!r) throw new HttpError(404, 'Checklist não encontrado');
    const m = typeof r.relatorio === 'string' ? JSON.parse(r.relatorio) : r.relatorio;
    return { modelo: m ? normalizarModelo(m) : null, padrao: MODELO_PADRAO, variaveis: VARIAVEIS };
  });

  app.put('/api/checklists/:id/relatorio', { limit: 1024 * 1024 }, gestao, async (req) => {
    let m;
    try { m = req.body.modelo == null ? null : normalizarModelo(req.body.modelo); } catch (e) { throw new HttpError(400, e.message); }
    const id = v.id(req.params.id);
    await db.tx(async (c) => {
      const ck = (await c.query(`SELECT id, nome, modelo_id FROM checklists WHERE id = $1`, [id])).rows[0];
      if (!ck) throw new HttpError(404, 'Checklist não encontrado');
      if (!m) { await c.query(`UPDATE checklists SET modelo_id = NULL, relatorio = NULL WHERE id = $1`, [id]); return; }
      if (ck.modelo_id) await c.query(`UPDATE relatorio_modelos SET modelo = $1::jsonb, atualizado_em = now() WHERE id = $2`, [JSON.stringify(m), ck.modelo_id]);
      else {
        const n = (await c.query(`INSERT INTO relatorio_modelos (nome, modelo) VALUES ($1, $2::jsonb) RETURNING id`, ['Relatório · ' + ck.nome, JSON.stringify(m)])).rows[0];
        await c.query(`UPDATE checklists SET modelo_id = $1 WHERE id = $2`, [n.id, id]);
      }
    });
    return { ok: true, modelo: m };
  });

  // Prévia do PDF com dados de exemplo (não grava nada)
  app.post('/api/checklists/:id/relatorio/previa', { limit: 1024 * 1024 }, escritorio, async (req, res) => {
    let m;
    try { m = normalizarModelo(req.body.modelo || {}); } catch (e) { throw new HttpError(400, e.message); }
    const r = await desenhar(exemplo(m, ''));
    pdf(res, { ...r, nome: 'Previa_relatorio.pdf' }, false);
  });

  // ---------- Assinatura do cliente ----------
  app.get('/api/tarefas/:id/assinatura', leitura, async (req) => {
    const id = v.id(req.params.id);
    const ass = await db.one(`SELECT nome, documento, cargo, assinado_em FROM relatorio_assinaturas WHERE tarefa_id = $1 AND assinado_em IS NOT NULL ORDER BY assinado_em DESC LIMIT 1`, [id]);
    const pend = await db.one(`SELECT criado_em, expira_em FROM relatorio_assinaturas WHERE tarefa_id = $1 AND assinado_em IS NULL AND expira_em > now() ORDER BY criado_em DESC LIMIT 1`, [id]);
    return { assinado: ass, pendente: pend };
  });

  app.post('/api/tarefas/:id/assinatura', escritorio, async (req) => {
    const id = v.id(req.params.id);
    if (!(await db.one(`SELECT 1 AS ok FROM tarefas WHERE id = $1`, [id]))) throw new HttpError(404, 'Atividade não encontrada');
    const token = crypto.randomBytes(24).toString('base64url');
    const r = await db.one(
      `INSERT INTO relatorio_assinaturas (tarefa_id, token_hash, criado_por, expira_em) VALUES ($1, $2, $3, now() + ($4 || ' days')::interval) RETURNING expira_em`,
      [id, hash(token), req.user.id, String(DIAS_LINK)]);
    // endereço do link: o APP_URL configurado (o cabeçalho Host vem do navegador e pode ser forjado)
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const base = process.env.APP_URL ? config.appUrl : (host ? `${config.appUrl.startsWith('https') ? 'https' : (req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http')}://${host}` : config.appUrl);
    return { link: `${base}/assinar/${token}`, expira_em: r.expira_em };
  });

  app.get('/assinar/:token', async (req, res) => {
    let html;
    try { html = paginaAssinatura(await porToken(req.params.token), req.params.token); }
    catch (e) { html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/css/app.css"></head><body><div class="card empty" style="margin:24px auto;max-width:560px"><h2 style="margin-bottom:8px">Assinatura de relatório</h2><p>${esc(e.message)}</p></div></body></html>`; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  });

  app.get('/assinar/:token/relatorio.pdf', async (req, res) => {
    const a = await porToken(req.params.token);
    const r = await gerarRelatorio(a.tarefa_id);
    if (!r) throw new HttpError(404, 'Relatório não encontrado');
    pdf(res, r, req.query.baixar === '1');
  });

  app.post('/api/assinar/:token', { limit: 1024 * 1024 }, async (req) => {
    const a = await porToken(req.params.token);
    if (a.assinado_em) throw new HttpError(409, 'Este relatório já foi assinado');
    const nome = v.str(req.body.nome, 'o nome completo', { min: 3, max: 120 });
    const doc = v.str(req.body.documento, 'o documento', { max: 40, opcional: true });
    const cargo = v.str(req.body.cargo, 'o cargo', { max: 80, opcional: true });
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.imagem || ''));
    if (!m) throw new HttpError(400, 'Faça a assinatura no quadro');
    const img = Buffer.from(m[1], 'base64');
    if (img.length < 200 || img.length > 600 * 1024 || img[0] !== 0x89) throw new HttpError(400, 'Assinatura inválida');
    const ip = String(req.ip || '').slice(0, 60); // IP visto pelo proxy confiável (o X-Forwarded-For da esquerda pode ser forjado)
    const r = await db.query(
      `UPDATE relatorio_assinaturas SET nome = $1, documento = $2, cargo = $3, imagem = $4, ip = $5, assinado_em = now() WHERE id = $6 AND assinado_em IS NULL`,
      [nome, doc, cargo, img, ip, a.id]);
    if (!r.rowCount) throw new HttpError(409, 'Este relatório já foi assinado');
    await db.query(`INSERT INTO tarefa_eventos (tarefa_id, tipo, detalhe) VALUES ($1, 'assinatura', $2)`, [a.tarefa_id, `Relatório assinado por ${nome}${cargo ? ' (' + cargo + ')' : ''}`]);
    return { ok: true };
  });

  // ---------- Evidências (.zip) ----------
  app.get('/api/tarefas/:id/evidencias.zip', escritorio, async (req, res) => {
    const id = v.id(req.params.id);
    const t = await db.one(`SELECT t.id, a.nome AS atividade, e.nome AS endereco, e.codigo FROM tarefas t JOIN atividades a ON a.id = t.atividade_id JOIN enderecos e ON e.id = t.endereco_id WHERE t.id = $1`, [id]);
    if (!t) throw new HttpError(404, 'Atividade não encontrada');
    const arqs = await arquivosDeFotos([id], () => 'fotos/');
    const rel = await gerarRelatorio(id);
    if (rel) arqs.unshift({ nome: rel.nome, dados: rel.bytes });
    zip(res, criarZip(arqs), `Evidencias_${nomeArquivo(`${t.codigo || ''}_${t.endereco}_${t.atividade}`, 80)}.zip`);
  });

  // Lista das evidências do endereço (o navegador baixa as fotos e monta o .zip, sem limite de tamanho do servidor)
  app.get('/api/enderecos/:id/evidencias', leitura, async (req) => {
    const id = v.id(req.params.id);
    const e = await db.one(`SELECT id, nome, codigo, municipio, uf FROM enderecos WHERE id = $1`, [id]);
    if (!e) throw new HttpError(404, 'Endereço não encontrado');
    const ts = await db.many(`SELECT t.id, a.nome AS atividade, t.status, t.extra FROM tarefas t JOIN atividades a ON a.id = t.atividade_id AND a.ativo
                               WHERE t.endereco_id = $1 ORDER BY t.extra, a.ordem, a.id`, [id]);
    const fotos = ts.length ? await db.many(
      `SELECT ev.id, ev.tarefa_id, ev.mime, ev.legenda, ev.tirada_em, ev.criado_em, ev.tamanho, i.texto AS item, ev.ajustada_em
         FROM evidencias ev LEFT JOIN checklist_itens i ON i.id = ev.item_id
        WHERE ev.tarefa_id = ANY($1) ORDER BY ev.tarefa_id, ev.item_id NULLS LAST, ev.criado_em`, [ts.map((t) => t.id)]) : [];
    for (const t of ts) t.fotos = fotos.filter((f) => f.tarefa_id === t.id);
    return { endereco: e, tarefas: ts, total: fotos.length };
  });

  app.get('/api/enderecos/:id/evidencias.zip', escritorio, async (req, res) => {
    const id = v.id(req.params.id);
    const e = await db.one(`SELECT id, nome, codigo FROM enderecos WHERE id = $1`, [id]);
    if (!e) throw new HttpError(404, 'Endereço não encontrado');
    const ts = await db.many(`SELECT t.id, a.nome AS atividade, a.ordem FROM tarefas t JOIN atividades a ON a.id = t.atividade_id WHERE t.endereco_id = $1 ORDER BY a.ordem, a.id`, [id]);
    const pasta = new Map(ts.map((t, i) => [t.id, `${String(i + 1).padStart(2, '0')}_${nomeArquivo(t.atividade, 40)}/`]));
    const arqs = await arquivosDeFotos(ts.map((t) => t.id), (tid) => pasta.get(tid));
    for (const t of ts) {
      const temAlgo = arqs.some((a) => a.nome.startsWith(pasta.get(t.id)));
      if (!temAlgo) continue;
      const rel = await gerarRelatorio(t.id);
      if (rel) arqs.push({ nome: pasta.get(t.id) + rel.nome, dados: rel.bytes });
    }
    if (!arqs.length) throw new HttpError(404, 'Este endereço ainda não tem fotos');
    zip(res, criarZip(arqs), `Evidencias_${nomeArquivo(`${e.codigo || ''}_${e.nome}`, 80)}.zip`);
  });
};
