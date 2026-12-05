# ActiveLabel — direção visual "Instrument"

**Conceito.** Um instrumento de laboratório: preciso, calmo e denso, com dados em primeiro plano. Inspirado no nível de
acabamento de ferramentas comerciais de anotação, MLOps e dashboards SaaS. Sem cópia de marca ou asset. Três assinaturas:
**shell escuro "ink"** (sidebar escura nos dois temas), **números em mono tabular** e **um único accent, "Iris"** (indigo elétrico).
As cores de dado (classes, séries, tipo de anotação) ficam livres do accent da UI e não competem com ele.

**Tipografia.** Fontes do sistema, sem download: `Segoe UI Variable` / SF Pro / system-ui para a interface, e `Cascadia Mono` /
SF Mono / ui-monospace para todo número, métrica, contagem, nome de arquivo e id de run (`tabular-nums`, tracking -0,01 a -0,03em).
Escala: 11 · 12 · 13 · 14 (base) · 16 · 20 · 24 · 32 (número de destaque). Pesos 400/500/600. Títulos com tracking -0,015em.

**Paleta.** Neutros "graphite" frios (gray-0…950). Accent Iris: light `#4744d9` (6,4:1 no branco), dark `#5b5ef0` nos fills e `#9ea4ff`
no texto (7,6:1 na surface escura). Status: success / warning / danger, cada um com `-text` (≥4,5:1) e `-soft` (fundo).
Signal lime `#b6f24a` só para "em execução" no shell. Texto light 17,9 / 7,4 / 4,9:1; dark 15,6 / 8,0 / 4,9:1.
As 8 cores categóricas (classes e séries) seguem uma ordem fixa, já validada para daltonismo (CVD), com passos próprios no escuro.
A cor segue a classe, não a posição no ranking. Tipo de anotação: Detecção azul, Segmentação aqua, Classificação violeta, Pose laranja.

**Escalas.** Espaço base 4 (4…64). Raio: 4 badge/checkbox · 6 botão/input · 8 miniatura/menu · 12 card · 16 dialog.
Sombras em camadas, bem sutis no light (`xs/sm/md/lg`). No dark a separação vem das bordas e quase não há sombra. Foco: anel de 3 px no accent em todo controle.
**Altura única de controle: 34 px** (28 px no `sm`, 40 px no `lg`). Input, select e botão ficam alinhados na mesma linha.

**Ícones.** Traço de 1,6 px com pontas arredondadas, grid de 24 e tamanhos de 16/20 px (estilo outline, desenhados à mão no mockup).
Cada ícone tem um só significado: Curadoria = brilho, Modelos = cubo, Pré-anotar ganha outro ícone.

**Densidade.** Média-alta, para trabalho com dados. Linhas de tabela com 44–52 px, cards com padding de 20 px, toolbars com 34 px.
O layout ocupa toda a largura. A leitura fica controlada pelos componentes, e o conteúdo nunca fica espremido no centro da tela.

**Movimento.** 120/180/280 ms com `ease-out`. Hover eleva o card (1 px + sombra md). As transições de tema e da sidebar mobile
ficam em 280 ms. Status "em execução": o ponto pisca e o anel gira. Tudo isso é desligado com `prefers-reduced-motion`.

**Componentes.**
- Botões: há um só primário por área. O primário é sólido, com brilho interno de 1 px. O secundário é surface com borda.
  O ghost serve para ações de linha. O danger usa só texto vermelho. O estado desabilitado usa a superfície rebaixada (`bg-sunken`) e não fica com o texto quase invisível.
- Inputs e select: 34 px, borda que escurece no hover e anel no foco. Checkbox, switch e segmented control são componentes próprios, sem visual nativo.
- Tabs: sublinhado de 2 px no accent, com contador em mono e scroll horizontal sem barra no mobile.
- Cards: borda sutil, raio 12, header de 14/20 px com ações à direita. Stat tiles unidos numa faixa com divisórias.
- Tabelas: cabeçalho sticky com `aria-sort`, números alinhados à direita em mono, linha selecionada em accent-soft e ★ no melhor resultado.
- Badges: 20 px, raio 4, ponto de status. O chip de tipo é arredondado e leva quadradinho na cor do tipo. Os chips de filtro aparecem em accent-soft e têm ×.
- Empty state: ícone em quadrado accent-soft, uma frase, um primário e borda tracejada.
- Miniaturas anotadas: moldura de 4 px, caixas na cor da classe com rótulo sólido, checkbox no hover e flags sólidas (Desfocada, Duplicata).

**App shell.** Sidebar de 248 px, sempre escura, com:
- marca e seletor de workspace;
- navegação global (Projetos, Fila de jobs, Modelos públicos);
- **os 6 passos do projeto** em dois grupos, Dados e Modelo, com estado (✓, número, ponto lime) e métrica.

No rodapé ficam Componentes, Configurações e Documentação. A top bar de 52 px fica translúcida e mostra o **breadcrumb**
(Workspace / Projetos / Projeto / Passo), a busca `Ctrl K`, o idioma e o tema. Abaixo de 960 px a sidebar vira drawer.
Em 390 px o breadcrumb mostra só a página atual, os stats viram 2 colunas e os filtros vão para o botão "Filtros".

**O que muda em relação a hoje, e por quê.**
1. A barra de passos horizontal sai do conteúdo e vai para a sidebar. Ela fica fixa (não pula 37 px) e sempre visível.
   A visão geral do projeto ganha um pipeline com métrica por passo.
2. Curadoria **resultado primeiro**: 6 tiles de problema no topo, abas para Mapa, Unicidade, Distribuição e Busca, e os grupos para decidir
   ("Manter a 1ª" / "Ignorar"). Os limiares passam para um painel recolhido.
3. Galeria profissional: filtros laterais (status, classe com contagem, tamanho, objetos por imagem, divisão), chips ativos,
   ordenação, slider de tamanho, caixas on/off e barra de seleção em lote.
4. Treino: tabela de runs ordenável e curvas comparadas (3 runs, mesma cor da tabela, rótulos diretos, crosshair e tooltip, exportação em CSV).
5. Sistema visual: as cores fixas (hardcoded) dão lugar a tokens semânticos (`tokens.css`), a altura de controle fica única e o accent fica separado das cores de dado.
   Os números passam a mono, e o light e o dark ficam no mesmo nível de acabamento.

**Arquivos.** `tokens.css` (tokens), `ui.css` (componentes e shell), `shell.js` (sidebar, top bar, tema, ícones),
`mock.js` (miniaturas fictícias), mais as páginas `index`, `projects`, `project`, `gallery`, `curation` e `training`.html.
