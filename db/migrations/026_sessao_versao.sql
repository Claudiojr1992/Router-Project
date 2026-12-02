-- Versão da sessão do usuário: troca de senha, redefinição ou desativação aumenta o número
-- e as sessões abertas antes (outros aparelhos, cookie roubado) deixam de valer.
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS sessao_v INT NOT NULL DEFAULT 0;
