-- Nome do endereço no carimbo da foto: agora opcional (o técnico liga no app). Fotos já tiradas podem ser ajustadas:
-- o escritório tira a linha do nome no navegador e a foto é substituída (ajustada_em muda o endereço da imagem, que sai do cache).
ALTER TABLE evidencias ADD COLUMN carimbo_nome BOOLEAN;      -- null = foto antiga (carimbo com nome, se tiver carimbo); true/false = escolhido no app
ALTER TABLE evidencias ADD COLUMN ajustada_em TIMESTAMPTZ;
