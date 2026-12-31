# ActiveLabel — guia em português

Conjuntos de imagens da curadoria ao modelo treinado, por etapas, numa interface web
simples (português e inglês, tema claro e escuro).

Um projeto vai das imagens ao modelo treinado em seis passos, em dois grupos: **Dados**
(imagens, anotações, curadoria) e **Modelo** (divisão dos dados, treinamento, modelos). Um
modelo treinado pode então pré-anotar imagens novas, que uma pessoa revisa no CVAT ou no
FiftyOne e devolve ao próximo treinamento.

```mermaid
flowchart TB
  subgraph G1["Dados"]
    direction LR
    A["1 Imagens"] --> B["2 Anotações"] --> C["3 Curadoria"]
  end
  subgraph G2["Modelo"]
    direction LR
    D["4 Divisão dos dados"] --> E["5 Treinamento"] --> F["6 Modelos"]
  end
  subgraph G3["Melhorar o modelo"]
    direction LR
    N["Imagens novas"] --> P["Pré-anotar"] --> R["Revisar"]
  end
  G1 --> G2
  G2 -- "modelo atual" --> G3
  G3 -- "imagens revisadas" --> G2
```

No desenho, o modelo atual pré-anota imagens novas, uma pessoa revisa, e as imagens revisadas entram numa
nova divisão e num novo treinamento.

Os nomes de botões e abas citados aqui são os da interface em português. *Task*, *Job* e *Fold* são
a mesma palavra nos dois idiomas, como no CVAT. Os documentos em inglês
(README, `docs/`) citam a interface em inglês.

## Instalar

Python 3.12 ou mais novo. O ActiveLabel não está no PyPI: um comando `pip` instala o wheel de um release do
GitHub, sem git e sem conta.

**Pelo wheel do release** (para usar):

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate    Linux/macOS: source .venv/bin/activate
python -m pip install https://github.com/karemdm/activelabel/releases/download/v0.8.2/activelabel-0.8.2-py3-none-any.whl
python -m pip install "activelabel[fiftyone] @ https://github.com/karemdm/activelabel/releases/download/v0.8.2/activelabel-0.8.2-py3-none-any.whl"  # no lugar da linha acima: o núcleo mais o FiftyOne
activelabel serve --open
```

O comando usa a versão 0.8.0; a página [Releases](https://github.com/karemdm/activelabel/releases) tem a mais
nova (troque a versão nos dois pontos da URL). O mesmo wheel pode ser baixado e instalado na pasta do arquivo:
`python -m pip install "./activelabel-0.8.0-py3-none-any.whl"`.

**A partir de um clone** (para desenvolver, ou para usar o código mais novo da `main`; precisa do git):

```bash
git clone https://github.com/karemdm/activelabel.git
cd activelabel
python -m venv .venv
# Windows: .venv\Scripts\activate    Linux/macOS: source .venv/bin/activate
python -m pip install -e .              # o núcleo
python -m pip install -e ".[fiftyone]"  # o núcleo mais o FiftyOne (".[all]" é igual; ".[dev]" o inclui)
python -m pip install -e ".[dev]"       # para desenvolver: FiftyOne mais as ferramentas de teste e lint
```

O núcleo é uma instalação leve: projetos, imagens, medidas de curadoria e o mapa de similaridade,
anotações, tasks, vídeos, sincronização com o CVAT, datasets, treinamento e pré-anotação. O extra
acrescenta o FiftyOne:

| Instalação | O que traz |
| --- | --- |
| o núcleo (sem extra) | tudo o que está acima; os pacotes de treino não fazem parte dela, vão para um ambiente de treino separado, instalado no primeiro uso (docs/TRAINING.md) |
| o extra `[fiftyone]` (ou `[all]`) | também o App do FiftyOne, a ferramenta de anotação do FiftyOne, a importação de projetos do CVAT (lidos com o leitor de CVAT do FiftyOne) e o mapa de similaridade no App |

Sem o FiftyOne, o que depende do extra responde HTTP 501 `fiftyone_not_installed` com o comando de
instalação, e o resto funciona. *GET /api/features* mostra o que está instalado e quanto espaço o ambiente
de treino ocupa; *DELETE /api/training/environment* remove esse ambiente (o próximo treino instala de novo o
que precisar).

*Configurações do app*, no rodapé da barra lateral, reúne o idioma e o tema (claro, escuro ou o do sistema), os *Componentes*
e as ferramentas do workspace. O log do servidor fica em `<workspace>/logs/activelabel.log`; *Baixar
diagnóstico* gera um zip com o log, as versões, a fila, as atividades, a verificação de integridade dos projetos
e o ambiente de treino, para anexar a um relato de problema (senhas, tokens e a pasta pessoal ficam de fora).
*Verificar integridade* confere cada projeto, um de cada vez, e lista os problemas de cada um; *Ver e corrigir*
abre a aba *Integridade* do projeto, onde ficam as correções.

## Rodar

```bash
activelabel serve --open
```

Com um `--host` que não seja de loopback (`0.0.0.0`, o endereço de uma placa de rede), outras máquinas da rede
alcançam o servidor: o `serve` cria então um token de acesso para aquela execução e mostra o endereço a abrir com
ele (`http://<máquina>:<porta>/?token=...`). A primeira visita com o token grava um cookie `HttpOnly` e
`SameSite=Strict` e tira o token do endereço; um pedido de outra máquina sem ele recebe HTTP 401
(`token_required`). Pedidos deste computador não precisam de token.

Opções de `serve`: `--host` (padrão `127.0.0.1`), `--port` (padrão `8090`) e `--open` (abre o
navegador); `activelabel --version` mostra a versão instalada. Sem ativar o ambiente, use o lançador do repositório, que roda o Python da pasta
`.venv` ao lado dele: `activelabel.cmd serve --open` (Windows) ou `./activelabel.sh serve --open`
(Linux, macOS). A interface abre em `http://127.0.0.1:8090`. O serviço não tem login: mantenha o
host padrão `127.0.0.1`, a não ser numa rede confiável.

## Passo a passo

### Criar o projeto

Na lista de projetos, *Novo projeto*: nome, descrição e **tipo** (classificação, detecção,
segmentação, keypoints ou regressão). O número do projeto é automático. As classes são opcionais, mas um projeto de keypoints pede os nomes dos pontos (um por linha) e um de regressão pede ao menos um alvo;
podem vir dos arquivos de anotação, ser digitadas (Enter ou vírgula adiciona uma classe) ou coladas como lista. Num
projeto de keypoints, *Editar* tem a seção *Keypoints*: os nomes dos pontos (um por linha, na ordem dos pontos),
os *pares esquerda/direita* (pontos que trocam de lugar quando a imagem é espelhada; *Sugerir pelos nomes* usa nomes
como `left_eye` e `right_eye`, e *Nenhum ponto tem par esquerda/direita* marca que não há pares) e as linhas do
*Esqueleto*. Eles vêm também dos arquivos que você importa (COCO, YOLO com `flip_idx` e o esqueleto de um projeto do
CVAT), vão para as exportações COCO e YOLO e são o padrão do espelhamento no aumento de dados. Um projeto que já existe no CVAT pode
ser importado em vez de criado (veja [IMPORT.md](IMPORT.md), em inglês).

Num projeto de segmentação, o formulário de criação e depois *Editar* escolhem o *Modo de segmentação*: *Cada objeto separado* (pessoas, carros,
células: cada objeto com a sua máscara) ou *Regiões por classe* (céu, estrada, tecido: uma máscara por classe). Um
projeto com modelos de instância salvos não passa para regiões por classe, e o motivo aparece logo abaixo dos
cartões; ao voltar para objetos separados, um aviso lembra que objetos sobrepostos viram regiões por classe.

*Editar* também tem a seção *Atributos dos rótulos* (todos os tipos, menos regressão): campos extras de cada rótulo,
como cor, oculto ou placa. Cada atributo tem nome (letras, dígitos e `_`), tipo (*Texto*, *Número*, *Sim/não* ou
*Lista de opções*, com as opções separadas por vírgula), um padrão, as classes que o têm (nenhuma marcada: todas) e
*Pode mudar entre frames* (para tracks no CVAT). Um rótulo guarda só os valores diferentes do padrão; sem valor,
vale o padrão. No FiftyOne os atributos aparecem no painel de edição do rótulo (caixa de seleção, lista ou texto;
o FiftyOne oferece todos para todas as classes, e o *Trazer* guarda só os da classe do rótulo); no CVAT eles viram
atributos dos labels e vão e voltam na sincronização. A revisão conta *Atributos alterados* à parte das edições, a
janela da imagem lista os valores de cada objeto (padrões em cinza) e o resumo de *Anotações* conta os rótulos por
valor. Eles vêm também do CVAT XML, do `attributes` do COCO e de um projeto importado do CVAT, e vão para a
exportação COCO das versões do dataset. Os nomes que as ferramentas já usam (`confidence`, `activelabel_model`,
`label`...) não podem ser atributos. A página do projeto
abre na visão geral: os seis passos, em dois grupos, cada um com um marcador (feito, pede atenção, em
andamento), o seu número e o seu estado, e um botão para seguir para o próximo passo. Abaixo deles, o card
*Saúde dos dados* mostra as imagens anotadas, a cobertura, os objetos, a classe mais rara e os objetos por
classe nas cores das classes, e o card *Curadoria* mostra quantas imagens têm cada tipo de problema. Os cards *Versões do dataset* e
*Modelos* mostram as três versões mais novas com a barra da divisão e o modelo atual primeiro, com o seu
tipo e a métrica de validação. O card *Treinamento* mostra o treino em andamento (ou o último) com uma
pequena curva da métrica de validação por epoch, e *Atividade recente* mostra os jobs mais novos do projeto. Dentro de um projeto a cor de destaque é a do seu tipo
(por exemplo verde-azulado na classificação, violeta na detecção), sempre junto do ícone e do nome do tipo;
a página inicial continua azul. Cada tela tem um único botão cheio, o próximo passo dela (por exemplo *Excluir
sugeridas* na Curadoria ou *Pré-anotar com este* no modelo atual); os demais botões são contornados. Quando o
passo seguinte está em outra etapa, a linha *Próximo passo* leva até ela com um botão contornado.

No ActiveLabel, *task* é um pacote de imagens, como no CVAT; o tipo do projeto é o que a
interface chama de *Tipo*.

### Grupo Dados

**1. Imagens.** Três abas:

- *Galeria*: a grid de imagens, com uma aba por task (cada uma com o número de imagens), filtro por job e o painel de filtros ao lado (status,
  classes, tamanho do objeto, objetos por imagem e a parte da versão mais recente da divisão dos dados), cada valor com o número de imagens; os filtros em uso
  aparecem como chips com ×. Numa tela estreita, o painel abre pelo botão *Filtros*. As anotações aparecem
  sobre as miniaturas na cor da classe (o botão *Anotações* as esconde), um controle deslizante muda o tamanho
  das miniaturas e a ordem pode ser a do projeto, mais antigas primeiro, nome ou mais objetos. As imagens
  selecionadas (Shift+clique marca um intervalo; espaço marca o card em foco) ganham uma barra com *Selecionar
  todas*, *Editar no FiftyOne* e *Excluir selecionadas*. *Adicionar imagens* abre o mesmo diálogo de
  *Nova task* da aba *Tasks e jobs*.
- *Galeria*, visualizador: ao clicar numa imagem, a janela desenha as anotações sobre ela (só leitura; a edição
  continua no CVAT e no FiftyOne): caixas, polígonos, keypoints e, em classificação, a classe no canto, cada uma
  com a cor da sua classe. O painel lista as classes com a quantidade, e *Mostrar anotações* liga e desliga o desenho
  (fica lembrado). Num projeto de keypoints com esqueleto definido, as linhas entre os pontos também são desenhadas
  e o nome de cada ponto aparece ao passar o mouse. Pré-anotações ainda não revisadas aparecem tracejadas, com a confiança (por exemplo "cat 87%").
  Cada classe do painel tem uma caixa que mostra ou esconde os seus objetos. O zoom vai até 8 vezes (roda do mouse,
  pinça no celular ou os botões −, + e *Ajustar*) e a imagem ampliada é arrastada para mudar de lugar. Teclas: ← e →
  passam de imagem, Esc fecha, 0 ajusta a imagem, + e − mudam o zoom.
- *Tasks e jobs*: as tasks do projeto (cada envio de imagens, ou cada vídeo, é uma task),
  divididas em jobs do tamanho que você escolher, como no CVAT. Em *Nova task* solte
  arquivos, uma pasta, um .zip ou um vídeo. Os arquivos são guardados sem alteração (o tipo da imagem vem do conteúdo, não da extensão); imagens
  idênticas entram uma só vez; arquivos ilegíveis aparecem na lista com o motivo.
  Num projeto de classificação, se as imagens vieram em pastas por classe (uma pasta ou um .zip com uma
  subpasta por classe), o fim do envio mostra as classes encontradas, com o número de imagens de cada uma
  (as novas marcadas), e *Usar o nome da pasta como classe* rotula as imagens sem um segundo envio em
  *Importar*. Imagens que já têm classe a mantêm; pastas `train`, `val` e `test` não são classes
  (ficam de fora, e o split do dataset continua sendo feito no passo 4). Cada task e cada job
  tem um menu para abrir: *Editar no FiftyOne* e *Abrir no CVAT*; o item que ainda não pode ser usado
  fica desativado, com o motivo escrito embaixo (por exemplo, projeto não vinculado ao CVAT). O FiftyOne
  não edita keypoints: num projeto de keypoints o menu oferece *Ver no FiftyOne*, e os pontos são
  editados na janela da imagem (*Editar pontos*; no FiftyOne, *Editar no ActiveLabel*) ou no CVAT. Se um envio for interrompido no meio, a task fica fechada e marcada como incompleta; as imagens
  que faltam vão numa task nova. Detalhes: [TASKS.md](TASKS.md) e [VIDEO.md](VIDEO.md).
- *Integridade*: confere, sem alterar nada, se cada imagem ainda tem o seu arquivo, se as versões da divisão
  dos dados ainda têm todas as imagens (uma task ou imagem excluída depois da versão a deixa incompleta) e se há
  anotações de imagens que não existem. Miniaturas sem imagem no cache aparecem só como nota.
  Duas correções, cada uma após confirmação: *Remover registros sem arquivo* tira do projeto as imagens cujo arquivo
  sumiu, com as anotações delas (se uma versão da divisão usa essas imagens, a confirmação diz quais e as exclui
  junto); *Refazer miniaturas* apaga as miniaturas sem imagem e gera as que faltam.

**2. Anotações** (opcional). Seis abas em dois grupos: *Ver* (*Resumo*, *Próximas imagens*) e *Trazer* (*Pré-anotar*, *Importar*, CVAT, FiftyOne); no celular cada grupo fica numa linha e a aba aberta fica sempre à vista. *Abrir no CVAT*, na aba CVAT, abre o projeto vinculado (ou a task ou o job escolhido) e *Editar no FiftyOne*, na aba
FiftyOne, abre o App para editar; quando o projeto ainda não pode ser aberto no CVAT (sem configuração, sem vínculo ou ainda fora do CVAT), a aba diz o motivo em uma linha, no lugar do botão. As edições voltam: por *Comparar com o CVAT* e por uma sessão de edição do FiftyOne.

- *Resumo*: o que o projeto já tem, em blocos (imagens anotadas, anotações, classes com anotação,
  a revisar) e as classes mais frequentes, com busca e *Ver todas*. Quando há pré-anotações esperando revisão,
  *Revisar N pré-anotadas* (ou um clique no bloco *A revisar*) abre a aba *Pré-anotar*; sem nada a revisar,
  *Próximo passo* leva à Curadoria.
- *Pré-anotar*: um modelo salvo (ou um modelo público) sugere anotações para as imagens de uma
  task (veja o fim deste guia e [PREANNOTATE.md](PREANNOTATE.md)).
- *CVAT* (a revisão no CVAT é feita só por aqui): sincroniza as anotações com o CVAT nos dois sentidos. *Comparar com o CVAT* mostra o
  que mudou de cada lado, você revisa (e resolve os conflitos) e confirma com *Aplicar a
  sincronização*; nada muda antes disso ([ANNOTATION.md](ANNOTATION.md) e [SYNC.md](SYNC.md)).
  Se o projeto vinculado foi apagado no CVAT, a tela avisa; use *Desvincular* e compare de novo
  para criar um projeto novo. Só as diferenças são enviadas; uma classe renomeada no CVAT é renomeada
  aqui (também nas pré-anotações e nos modelos salvos, que mostram "Classes renomeadas desde o treino"), uma task renomeada de um lado é renomeada do outro, esqueletos do CVAT viram poses, polígonos de uma classe num mesmo grupo do CVAT
  (também em tracks) são um objeto em várias partes e o que não pode ser convertido é contado
  na revisão. Descartar uma comparação apaga o plano, para que outra aba não o aplique.
- *FiftyOne*: *Editar no FiftyOne* envia as imagens (todas, ou as que você escolher em *Escolher imagens*) e abre o App
  do FiftyOne, que mostra só o `ground_truth`. Para uma imagem só, o caminho curto: na galeria de *Imagens*,
  clique na imagem e em *Editar no FiftyOne*; o App abre direto nela. Depois de editar, *Enviar ao ActiveLabel*
  (no alto da janela da imagem) leva as edições ao projeto na hora, quando nada precisa de um olhar, e diz o que
  mudou; senão abre a revisão. *Revisar antes de aplicar*, na aba FiftyOne, faz sempre abrir a revisão, e uma
  sessão aplicada tem *Desfazer*. Ao clicar numa imagem, a janela já abre na aba *Annotate*, pronta
  para editar só com o mouse: clique numa caixa para selecioná-la, arraste-a para mover, arraste um canto ou um
  ponto do polígono para ajustar, troque a classe em *label* à direita, apague com a tecla *Delete* (vários de uma vez com a lixeira no alto da janela, *Apagar rótulos*, que se
  desfaz com a lixeira com seta ao lado) e desfaça
  com as setas ao lado de *Create* (ou Ctrl+Z); depois *Trazer as edições* lê as alterações e mostra as diferenças, e você usa *Aplicar alterações* (ou
  *Descartar estas alterações*). O esquema de rótulos que o App exige para editar é gravado pelo
  ActiveLabel; só as imagens editadas no FiftyOne trazem a versão de lá. Geometrias inválidas que voltam
  do FiftyOne são listadas como problema, nunca gravadas em silêncio.
  Enquanto o App tem edições que ainda não voltaram, a aba *FiftyOne* e o cabeçalho do projeto mostram
  *N imagens editadas no FiftyOne, ainda não no projeto*, com *Ver a sessão*, que leva à sessão onde elas estão
  (cada sessão mostra a sua contagem; uma sessão já aplicada e editada de novo ganha *Trazer as edições*). A contagem
  é atualizada quando a página abre e sempre que você volta para a janela, sem ler todas as imagens: só quando algo
  foi salvo no FiftyOne desde a última vez.
  Uma caixa ou polígono movido para longe no FiftyOne conta como *editado* (não como adicionado e removido), e as
  tags das imagens e dos rótulos criadas no FiftyOne voltam, aparecem na revisão e ficam guardadas no projeto.

- *Importar*: solte os arquivos de anotação (ou um .zip). O formato é detectado
  (COCO JSON, YOLO txt com `data.yaml`/`classes.txt`, Pascal VOC XML, XML do CVAT para
  imagens ou vídeo, MOT, pastas de classes), os arquivos são casados
  com as imagens e um relatório (que ocupa o lugar da área de soltar) mostra o que foi encontrado e os
  problemas. Rótulos sem a forma do tipo do projeto são avisados e ficam de fora. Nada é importado
  até você escolher: *Importar*, *Mudar o tipo para {tipo} e importar* (quando as anotações
  são de outro tipo), *Converter para {tipo} e importar* (por exemplo contornos em caixas) ou
  *Descartar*. Se o projeto já tem anotações, escolha também *Completar* (só as imagens ainda sem
  anotação recebem as do arquivo), *Somar objetos* (as já anotadas recebem também os objetos do arquivo que
  ainda não têm, sem duplicar os iguais) ou *Substituir*.
  Anotações feitas para um vídeo inteiro vão para uma task de vídeo, casadas pelo número do
  frame ([VIDEO.md](VIDEO.md)).

Antes de qualquer mudança que apague ou reescreva anotações em bloco (importação que substitui,
aplicação do FiftyOne ou do CVAT, classe renomeada no CVAT, restauração), o ActiveLabel faz uma cópia de
segurança das anotações; ficam as 20 mais recentes. Uma imagem revisada sem nenhum objeto (uma imagem
de fundo, por exemplo) não conta como anotada: aparece à parte, como "N sem objetos".

**3. Curadoria.** *Analisar imagens* mede brilho, contraste, nitidez, tamanho e um hash
perceptual de cada imagem. Depois da análise, o resultado vem primeiro: quadros contam as duplicatas exatas, as
quase duplicatas, as imagens borradas, as escuras ou claras, as anotações suspeitas (depois de uma verificação de
rótulos) e as de baixa unicidade (depois da unicidade), com uma barra da parte das imagens; clicar num quadro filtra
as imagens (clicar de novo mostra todas). Com as quase duplicatas, cada grupo mostra qual imagem fica e por quê, e
*Manter esta* troca a imagem que fica. Abaixo, as abas *Problemas*, *Mapa de semelhança*,
*Unicidade*, *Distribuição* e *Busca por texto* separam as partes da etapa. Os filtros por problema (borradas, escuras, claras, baixo contraste,
pequenas, proporção estranha, tons de cinza, quase duplicatas) mostram as imagens apontadas (um filtro
sem nenhuma imagem fica desativado);
*Excluir sugeridas (N)* exclui de uma vez as que provavelmente vale excluir; *Selecionar sugeridas (N)* só as
marca, para conferir antes. Selecione e use *Excluir
selecionadas* (reversível: aba *Excluídas*, botão *Restaurar selecionadas*) ou *Apagar
definitivamente* (pede confirmação). Os limites de brilho, contraste e nitidez ficam sob o respectivo histograma (uma linha tracejada os marca no gráfico) e os demais logo depois, tudo no painel recolhido *Limites* ao lado dos problemas, junto de um mapa de semelhança compacto que destaca as imagens do filtro escolhido; mudam sem medir de novo (antes da análise só aparecem *Analisar imagens* e *Abrir no FiftyOne*; as setas do teclado trocam de filtro) (limites que se contradizem, como escura acima de clara, são recusados); a análise guarda as medidas aos poucos, e uma análise (ou *Analisar de novo*) interrompida continua só com as imagens que faltavam; *Zerar análise* (no menu *…*) esquece as medidas, os problemas apontados e os grupos
de quase duplicatas (imagens, exclusões e anotações ficam). *Abrir no FiftyOne* abre o mesmo
filtro no App do FiftyOne; imagens marcadas com a tag `exclude` lá voltam com *Trazer exclusões
do FiftyOne*. A *Distribuição das anotações* mostra, em barras, os objetos e as imagens por classe, as imagens
por número de objetos e o tamanho das caixas (minúsculas até 1% da imagem, pequenas até 5%, médias até 25%,
grandes acima disso), para ver cedo se as classes estão desequilibradas; imagens excluídas não contam.
No App do FiftyOne, o menu de workspaces tem *ActiveLabel: distribuições* (grid, painel Histograms e, com o
mapa de semelhança, Embeddings); ele só fica disponível, não abre sozinho. Arquivos corrompidos não chegam até aqui: são rejeitados no envio. O *Mapa de
semelhança* agrupa as imagens parecidas: *Calcular mapa* lê cada imagem ativa com a rede que você
escolher no ambiente de treino (instalado no primeiro uso, na mesma fila dos treinos): a rede pequena do
ImageNet do torchvision (padrão, BSD-3-Clause) ou o DINOv2 do Hugging Face (small ou base, Apache-2.0), que
separa melhor quase duplicatas e grupos, mas é mais lento na CPU e precisa do pacote `transformers`, ou um
modelo de imagem e texto, OpenCLIP ViT-B/32 (LAION, MIT) ou SigLIP base (Apache-2.0), que também lê texto. A lista
mostra a licença e o tamanho do download de cada um; os pesos vão para a pasta temporária do cálculo e são
removidos depois. Um cálculo cancelado ou interrompido guarda os embeddings já feitos, e o próximo com a
mesma rede lê só as imagens que faltam. O mapa guarda o modelo com que foi feito: calcular com outro modelo substitui o mapa, nunca
mistura (as notas de unicidade do modelo antigo pedem novo cálculo, e as distâncias de quase duplicata mudam
de um modelo para outro: confira o limite "Quase duplicata pelo mapa de semelhança" ao trocar). Ele coloca as
imagens num mapa 2-D (t-SNE, ou PCA em conjuntos muito pequenos ou grandes) e as divide em grupos
(k-means), cada um com seu tamanho e sua imagem típica. *Reagrupar* (com progresso e Cancelar) agrupa o mesmo
mapa de novo sem recalculá-lo: *Automático*, um *Número de grupos* à sua escolha ou *Grupos de tamanho livre*
(HDBSCAN, com o *Menor grupo*); neste, as imagens que não cabem em grupo nenhum aparecem numa cor neutra e têm
um filtro próprio, *Sem grupo*, acima da grid. O mesmo mapa abre no App do FiftyOne (painel
Embeddings, execução `activelabel_similarity`, cores pelo campo `similarity_group`). Com o mapa pronto,
*Mostrar parecidas*, na janela de uma imagem da Curadoria, deixa na grid essa imagem e as 24 mais
parecidas com ela, da mais parecida para a menos (*Mostrar todas* volta); no App, a ordenação por
semelhança também funciona (índice `activelabel_similar`). Pares de imagens quase iguais para a rede (recortes, mudança de brilho, frames vizinhos de vídeo, que o
hash perceptual não pega) também viram quase duplicatas; o limite fica em *Limites* ("Quase duplicata
pelo mapa de semelhança", 0 desliga). Arquivos idênticos nunca chegam a ser duas imagens: o envio os
reconhece pelo conteúdo.

A *Unicidade* dá a cada imagem uma nota de 0 (tem uma quase gêmea) a 1 (a mais diferente), a partir do mapa:
*Calcular unicidade* precisa do mapa pronto (o botão diz isso enquanto ele não existe), entra na fila das
atividades pesadas, mostra o andamento e tem Cancelar. Com as notas, a grid pode ser ordenada por elas
(*Mais únicas primeiro* ou *Mais repetidas primeiro*) e filtrada para as imagens com unicidade *abaixo de* um
valor, o que acha as quase repetidas; a nota aparece em cada cartão enquanto um dos dois está ligado e no
detalhe da imagem. Um aviso diz quando as imagens mudaram desde as notas.

A *Busca por texto e classificação sem treino* funciona com o mapa feito por OpenCLIP ou SigLIP (com outro
modelo, o bloco diz o que fazer). *Buscar por descrição* ordena as imagens ativas por uma frase curta, de
preferência em inglês ("a person partly hidden", "a photo taken at night"), e a grid mostra as melhores (de
24 a 200), a melhor primeiro. *Classificar sem treino* (zero-shot) dá a cada imagem a classe do projeto cuja
frase mais combina com ela (*Frase de cada classe*, `a photo of a {}.` por padrão, com `{}` no lugar da
classe), com a confiança: softmax entre as classes no CLIP, sigmoide por classe no SigLIP. As sugestões nunca
substituem as anotações: cada classe vira um filtro da grid, das de maior confiança para as de menor, e o
cartão e a janela da imagem mostram a sugestão. As duas são atividades de CPU da fila: os textos são lidos com
o modelo do mapa no ambiente de treino (os pesos só são baixados quando você inicia uma) e guardados, então
repetir é rápido; se faltarem os pacotes do modelo, o bloco pede para calcular o mapa de novo. No FiftyOne, a
busca vai para o campo `text_search` e a visão salva *curation - text search* (as 100 melhores), e as sugestões
para o campo `zero_shot` (uma classificação com a confiança, separada do ground truth) e a visão salva
*curation - zero-shot*.

O bloco *Vídeos* (só aparece quando o projeto tem Tasks de vídeo) agrupa os frames de cada vídeo em **clips**:
trechos seguidos de frames parecidos, separados pela distância entre frames vizinhos no mapa de semelhança (ou,
sem mapa, pelo hash perceptual; a distância pode ser ajustada). Cada vídeo mostra quantos frames tem, quantos foram
excluídos, quantos são quase duplicados e a unicidade média, uma *Linha do tempo* com um quadrado por frame (mais
azul = mais único; riscado = excluído; barra amarela = com problemas) e uma tabela de clips. *Manter 1 frame a
cada N* deixa o primeiro frame de cada bloco de N (ou o mais único) e exclui o resto de um clip ou de todos, numa
só ação, depois de uma confirmação que diz quantos frames ficam e quantos saem. *Restaurar* traz de volta só os
frames que essa ação excluiu. *Clips com objetos* lista, por classe, os trechos de frames ativos seguidos que têm
anotações ou pré-anotações da classe (um frame excluído é pulado), com quantos objetos e quantas pré-anotações
esperam revisão: *Ver na galeria* mostra os frames do clip na galeria de imagens para revisar, e *FiftyOne* abre os
clips daquela classe nas visões de vídeo do FiftyOne. Para isso o ActiveLabel publica os vídeos guardados também
como um dataset de vídeo do FiftyOne (`<dataset do projeto>-videos`), com os frames já extraídos (nada é extraído de
novo) e as visões salvas *video - frames* (`to_frames`), *video - clips with objects* e *video - clips - <classe>*
(`to_clips`); os botões *Frames dos vídeos no FiftyOne* e *Clips com objetos no FiftyOne* abrem o App nele.

### Grupo Modelo

**4. Divisão dos dados.** Cria uma *versão do dataset*: partes de treino, validação e teste
(ou K folds mais uma parte de teste). Frames do mesmo vídeo e quase duplicadas ficam juntos,
e as classes são distribuídas de forma equilibrada; uma classe rara entra em todas as partes antes de as
proporções serem aplicadas. Escolha as tasks, as porcentagens (números inteiros que somam 100; para treinar é
preciso ter validação), imagens de fundo e, em *Avançado*, a seed (inteiro de 0 a 4294967295), o modo de vídeos e o intervalo de
segurança. Um vídeo fica inteiro numa parte quando dá; senão (*Dividir em trechos distantes quando
necessário*) é cortado em trechos espalhados ao longo do vídeo, e o interruptor *Descartar frames na
fronteira entre partes do mesmo vídeo* (ligado por padrão) tira os frames vizinhos dos trechos de
validação e teste; desligado, as métricas ficam otimistas.

Em *Grupos* você escolhe o que mais fica na mesma parte: *Imagens da mesma Task* ou *Imagens do mesmo grupo do
mapa de semelhança* (o mapa da Curadoria). Cada grupo vai inteiro para uma parte, então a validação e o teste
medem imagens diferentes das do treino; as classes continuam equilibradas o quanto os grupos permitem, também
com K-fold, e os vídeos não são cortados. Se houver menos grupos do que partes, a divisão é recusada com uma
mensagem clara. O interruptor *Distribuir os grupos do mapa de semelhança entre as partes* faz o contrário:
cada grupo do mapa (um tipo de cena) recebe sua parcela em todas as partes, como as classes. As opções do mapa
só ficam disponíveis depois de calcular o mapa na Curadoria.

A prévia e o cartão de cada versão mostram o **vazamento**: pares de imagens quase iguais que ficaram em partes
diferentes (mesmo conteúdo, hash perceptual ou embeddings do mapa de semelhança, com os limites da Curadoria),
contados por par de partes; *Ver os pares* mostra cada par lado a lado. Pares assim deixam as métricas
otimistas; para eliminá-los, rode a Curadoria de novo (quase duplicatas ficam juntas), mantenha os vídeos
inteiros ou mantenha os grupos juntos. A versão guarda o agrupamento e o relatório de vazamento.

A prévia mostra os avisos antes de salvar. A tabela de classes começa pelas mais raras, marca com um
ícone o zero de uma classe ausente de uma parte e mostra a fatia de cada classe em cada parte; o aviso de
classe ausente diz quantas imagens têm a classe e se daria para colocá-la em todas as partes (com outra
seed ou outras proporções). Abaixo da tabela, *Equilíbrio das classes em cada parte* mostra uma barra por
parte para cada classe: partes equilibradas têm barras de tamanho parecido. Rótulos que o modelo não conseguiria usar ficam de fora, com aviso, e uma
versão cujo treino ou validação ficaria vazio é recusada. Se os rótulos mudarem depois de criada a
versão, o cartão avisa "Rótulos mudaram depois desta versão" e oferece *Nova versão a partir desta*.
Cada parte tem a sua cor (treino, validação, teste e os folds), a mesma na barra, na legenda e no equilíbrio das
classes; o cartão de cada versão traz, fechado, o *Equilíbrio das classes em cada parte*, com as classes mais raras primeiro.
Cada versão tem *Treinar com esta versão* e *Exportar*: baixa a versão (imagens e rótulos, divididos como na
versão) em um zip YOLO ou COCO para outras ferramentas. Classificação só em YOLO (pastas por classe); regressão
não tem exportação. Detalhes: [DATASETS.md](DATASETS.md).

**5. Treinamento.** Escolha a versão do dataset, o modelo do catálogo e como começar
(transferência de aprendizado, fine-tuning ou do zero), em execução única, busca em grid (valores
separados por ponto e vírgula, com vírgula decimal: `0,01; 0,001`) ou todos os folds. Há curvas ao vivo (perda, métricas e taxa de aprendizado) e avaliação na parte de teste. O diálogo escolhe o modelo em três campos: a família, a arquitetura (ou a geração, no YOLO: YOLO26, YOLO11, YOLOv8) e o tamanho ou a variante (n, s, m, l, x; ResNet 18 a 152...); o que o modelo aprende vem do tipo do projeto. Num projeto de segmentação por regiões por classe, só aparecem as redes semânticas; num projeto de objetos separados, o campo *Tipo* começa em *Instância* e as redes semânticas aparecem ao trocar para *Semântica* (a máscara de cada classe é gerada a partir dos objetos). Trocar só o tamanho mantém os valores que você mudou. Estão disponíveis
classificação, detecção, segmentação semântica, segmentação por instância (Mask R-CNN) e
keypoints (torchvision); os modelos YOLO/Ultralytics (licença AGPL-3.0) aparecem quando você lê e aceita a
licença no próprio diálogo (*Ler e aceitar a licença…*; veja *Licences* em TRAINING.md, em inglês). No diálogo do treino você escolhe também o *Dispositivo* (*Automático*, *CPU*,
*GPU n* ou *GPU da Apple (MPS)*), como a foto vira a entrada quadrada (*Esticar*, *Letterbox* ou *Corte
central*, o mesmo na avaliação, na pré-anotação e no ONNX), o agendamento da taxa de aprendizado
(*Cosseno*, *Em degraus*, *Ciclo único*, *Platô*) com epochs de aquecimento (nunca mais que as epochs do treino; a
paciência da parada antecipada também fica abaixo delas), a precisão mista (numa GPU
CUDA) e as *Técnicas de aumento de dados* do nível escolhido; mudar uma técnica passa o nível para
*Personalizado*. Nos keypoints, o espelhamento horizontal troca os pares esquerda/direita do projeto (você pode
trocá-los neste treinamento); se o projeto ainda não os definiu, o diálogo avisa antes de ligar a técnica, e os níveis
prontos só espelham quando há pares definidos. Trocar de modelo mantém os valores que você mudou, quando o novo modelo os aceita, e
diz o que mudou. Se a GPU ficar sem memória, o batch é reduzido à metade até caber. Com pouca memória, a *Acumulação de gradiente* soma os gradientes de vários batches antes de cada passo do otimizador: o batch efetivo (batch × acumulação) aparece em *O que o treino usou*; no YOLO, 1 mantém o batch nominal do Ultralytics (64). *EMA dos pesos* guarda uma média móvel dos pesos, que é a usada na avaliação e no modelo salvo, e o *Corte de gradiente* limita a norma dos gradientes (0 = desligado); o YOLO já faz os dois sozinho e não os oferece. Contra classes raras, além dos pesos na perda, a *Amostragem do treino* (nas opções do modelo) pode ser *Balanceada por classe* ou por *Fator de repetição*: só as imagens de treino são sorteadas assim. Para imagens grandes com objetos pequenos (fotos aéreas, de inspeção), os modelos de detecção e de segmentação por instância de todas as famílias têm, nas opções do modelo, *Tamanho do tile (px)*, *Sobreposição dos tiles* e *Menor fração visível no tile*: com um tamanho acima de 0 (o padrão é 0, imagens inteiras), a versão do dataset é recortada em tiles (ladrilhos) sobrepostos antes do treino, as caixas e os polígonos são cortados em cada tile e os pedaços menores que a fração visível ficam de fora. O treino fica com os tiles que têm objetos e com o mesmo número de tiles vazios; a validação e o teste, com todos. *O que o treino usou* mostra os tiles, e o modelo salvo guarda essa escolha. Os pacotes
necessários são instalados sob demanda, em versões fixas e testadas, num ambiente separado. Nos resultados de detecção, instâncias e keypoints, *Curvas por limiar de confiança* mostra precision × recall e F1 × confiança de cada classe (ou a média das classes), também como tabela (*Ver como tabela*), e o
*limiar de confiança sugerido* (o de melhor F1 na validação), que vira a confiança inicial da pré-anotação com o
modelo salvo, e a matriz de confusão dos objetos nesse limiar (a linha e a coluna *(nenhum)* são os objetos
inventados e os perdidos; fora da diagonal, as classes que o modelo troca). Os treinos aparecem numa tabela que se ordena por qualquer coluna (clique no cabeçalho) e se filtra por texto e por tags; *Exportar CSV* baixa a tabela, e os cartões ficam a um clique. Nos detalhes de um treino, *Editar* dá a ele um nome, tags (separadas por vírgula) e uma nota, para achá-lo depois, e as curvas também se exportam em CSV, uma linha por epoch. Passe o ponteiro sobre um gráfico (ou dê foco a ele e use as setas) para ler os valores de cada epoch. Acima da tabela, uma faixa resume o melhor resultado, o número de treinos e o tempo total de treino; marcando treinos para comparar, os três primeiros escolhidos ganham as curvas lado a lado, cada um com sua cor (a mesma ao lado da caixa de seleção), e *Exportar CSV* salva as séries mostradas. *Repetir* abre o diálogo de novo treino preenchido com a configuração de um treino (inclusive a seed), para iniciar como está ou mudar algo antes; o *Modo determinístico* faz a mesma configuração dar os mesmos resultados no mesmo computador, e os detalhes do treino mostram em *Reprodutibilidade* a seed, a versão da divisão e o software usados; um treino que falhou ou foi cancelado pode ser continuado do último checkpoint com *Retomar*. Os avisos e as falhas de um treino aparecem na interface, no idioma escolhido, e o cartão do treino mostra *O que o treino usou* (dispositivo, batch, precisão). Detalhes: Nos resultados de regressão, *Resultados por alvo* traz uma tabela com RMSE, MAE, R², o número de imagens e a faixa dos valores reais de cada alvo, e um gráfico *Previsto × real* por alvo (a linha tracejada é a previsão perfeita); treinos antigos sem os pontos mostram só a tabela. Nos gráficos por epoch, valores muito acima dos demais (como o RMSE da primeira epoch de um treino do zero) ficam fora da escala, e uma nota diz quais. *Reproduzir* repete um treino com a mesma configuração; um treino que falhou ou foi cancelado pode ser continuado do último checkpoint com *Retomar*. Os avisos e as falhas de um treino aparecem na interface, no idioma escolhido, e o cartão do treino mostra *O que o treino usou* (dispositivo, batch, precisão). Detalhes:
[TRAINING.md](TRAINING.md).

**6. Modelos.** Cada cartão diz o tipo do modelo num chip (*Treinado*, *Público* ou *Próprio*) e traz a métrica em destaque. Use *Salvar como modelo* num treino concluído, marque os modelos que quer comparar (ou
*Selecionar todos*; os treinos concluídos se comparam do mesmo jeito em Treinamento; se os modelos vêm de
versões diferentes do dataset, um aviso diz que os valores não são diretamente comparáveis), escolha o
modelo atual (*Tornar atual*), baixe os pesos e exporte para ONNX ou TorchScript (*Exportar ONNX*,
*Exportar TorchScript*: classificação, segmentação semântica, detecção, instâncias e keypoints, de todas as
famílias; regressão virá depois). O arquivo exportado recebe a foto já redimensionada para o tamanho do
treinamento (a política de redimensionamento fica nos metadados); os detectores recebem uma imagem com
valores de 0 a 1 e devolvem `boxes`, `labels`, `scores` (e `masks` ou `keypoints`), com zero detecções
quando não há objetos. Os modelos YOLO são exportados pelo próprio Ultralytics, no formato dele. Detalhes de
entrada, saídas, opset e da conferência com o PyTorch: [TRAINING.md](TRAINING.md) (Export). *Adicionar modelo público* inclui um modelo já treinado por outros, sem treinar nada (no COCO para
detecção, keypoints e segmentação, no ImageNet para classificação; em regressão o botão não aparece); *Enviar modelo próprio* inclui um modelo
treinado em outro lugar (veja *Pré-anotar*).

*Avaliar* no cartão de um modelo roda o modelo nas imagens de **teste** da versão dos dados em que ele foi
treinado (nas de validação, se a versão não tem teste) e o FiftyOne compara as respostas com os seus rótulos. É
um trabalho da fila (um de cada vez; dá para cancelar). O cartão passa a mostrar, na largura toda: precisão,
revocação, F1 e mAP (acurácia e F1 macro numa classificação), as métricas de cada classe, a matriz de confusão e
*Ver as piores imagens* (até 50, que filtram *Imagens*). *Abrir no FiftyOne* abre o App nas imagens avaliadas:
lá, abra o painel *Model Evaluation* (o **+** ao lado das abas da amostra) e escolha `eval_m<N>` (por exemplo
`eval_m1`) para ver a matriz e comparar dois modelos. Marcando *TTA (espelhar)* ao lado de *Avaliar*, o modelo
também prevê na imagem espelhada e as respostas são juntadas (aumento de dados na previsão, desligado por padrão;
leva cerca do dobro do tempo), e o resultado diz *com TTA*. Um modelo treinado em tiles é avaliado nos mesmos
tiles, e o resultado diz *em tiles de N px*. Não vale para projetos de keypoints nem de regressão;
avaliar polígonos precisa do pacote `shapely`, que vem com `activelabel[fiftyone]`.

### Pré-anotar imagens novas com um modelo

1. Em *Imagens*, aba *Tasks e jobs*, crie uma *Nova task* com as imagens novas.
2. Em *Anotações*, aba *Pré-anotar*: escolha o modelo (o atual, por padrão), a task, quais
   imagens (não anotadas, ou pré-anotadas e ainda não revisadas) e o dispositivo. Em *Ajustes da
   pré-anotação* (recolhido, com um resumo do que mudou) dá para escolher só algumas classes do modelo
   e ajustar os parâmetros do tipo de modelo: confiança mínima (padrão 0,5 em classificação e 0,25 nos
   demais; num modelo de detecção, instâncias ou keypoints treinado aqui, o limiar sugerido pela validação do
   treino, indicado no formulário), IoU do NMS, máximo de objetos, tamanho mínimo, limiar da máscara e outros, cada um com seu
   padrão e "Restaurar". *Aumento de dados na previsão (TTA)*, desligado por padrão, roda o modelo também na
   imagem espelhada e junta as respostas: médias das probabilidades (classificação) ou dos logits de cada pixel
   (segmentação semântica), caixas e máscaras desespelhadas e fundidas (weighted boxes fusion) em detecção e
   instâncias. Em keypoints os pontos trocam de lado com os pares esquerda/direita do projeto, sem os quais o
   TTA é recusado. Um YOLO de detecção enviado como modelo próprio usa o `augment=True` do Ultralytics
   (espelhamento e escalas). Leva cerca do dobro do tempo. Em detecção e instâncias, *Tiles (px)* (0 = desligado,
   o padrão) roda o modelo em tiles sobrepostos da imagem (*Sobreposição dos tiles*) e, com *Também a imagem
   inteira*, na imagem toda; as caixas voltam para a imagem e são juntadas por classe, e um objeto na borda de
   dois tiles não sai duplicado. Um modelo treinado em tiles já começa com os tiles do treino (o formulário avisa).
   Leva cerca de tantas vezes mais quanto o número de tiles. Inicie. No *Histórico*, *Repetir com estes ajustes* preenche o formulário com os
   ajustes de uma execução.
   Imagens ilegíveis são contadas e puladas. Funciona para classificação, detecção,
   keypoints, segmentação (as máscaras viram polígonos) e regressão (veja abaixo). No cartão de um modelo em *Modelos*,
   *Pré-anotar com este* abre esta aba com o modelo escolhido.
3. Em *Para revisar*, use *Revisar no CVAT* ou *Revisar no FiftyOne*, corrija o que for
   preciso e traga de volta (sincronização com o CVAT, ou sessão de edição do FiftyOne). Ou
   escolha *Aceitar como estão*.
   No FiftyOne as pré-anotações ficam no campo `predictions`, em outra cor e com a confiança, ao lado de
   `ground_truth` (o que já foi revisado). Ajuste-as com o mouse como qualquer rótulo (mover, redimensionar,
   trocar a classe, apagar) e clique em *Aceitar pré-anotações* no alto da janela da imagem: escolha as
   selecionadas, as desta imagem ou as de toda a vista e a confiança mínima (0 aceita todas), e clique em
   *Execute*. As aceitas passam para `ground_truth`; *Descartar as outras pré-anotações destas imagens* apaga
   as que sobraram, e *Desfazer a aceitação* volta atrás. Na grade, *Aceitar pré-anotações da vista* faz o
   mesmo em todas as imagens de uma vez (por exemplo, tudo com confiança a partir de 0,8). Depois, *Enviar ao
   ActiveLabel*: a revisão conta as pré-anotações aceitas, e o *Desfazer* do cartão da sessão desfaz a
   aplicação.
4. Crie uma nova versão em *Divisão dos dados* e treine de novo. Pré-anotações não revisadas
   nunca entram numa versão do dataset.

### Máscaras a partir das caixas (SAM 2.1)

Num projeto de segmentação de objetos separados (num projeto de regiões por classe o bloco não aparece), um objeto
pode ter só a caixa, sem contorno: um retângulo desenhado por uma pessoa ou
uma caixa sugerida por um modelo. Em *Anotações*, aba *Pré-anotar*, o bloco *Máscaras a partir das caixas* dá uma
máscara a cada uma dessas caixas com o SAM 2.1 (Meta, Apache-2.0):

1. Escolha a task e o modelo: *SAM 2.1 small* (cerca de 185 MB de pesos, o padrão) ou *SAM 2.1 base+* (cerca de
   325 MB, bordas mais finas e mais lento na CPU). A lista diz quantas caixas sem máscara cada task tem.
2. Clique em *Criar máscaras* e confirme. Na primeira vez o ambiente de treinamento instala o que falta (torch,
   torchvision, transformers); os pesos são baixados só quando o job começa e apagados quando ele termina. O job
   entra na fila de processamento, onde dá para pará-lo.
3. Cada caixa vira uma pré-anotação com o contorno em polígonos e a nota do SAM para a máscara; classe, track e
   atributos ficam. Revise como qualquer pré-anotação (CVAT, FiftyOne ou *Aceitar como estão*). *Rejeitar* remove
   o objeto, com a caixa.

Objetos que já têm contorno nunca são alterados (a máscara de uma pessoa fica como está). Uma caixa mexida durante
o job, ou sem região na máscara, fica como estava, e o resultado conta quantas foram. Parar o job não grava nada.

**Em vídeo.** Quando a task escolhida foi criada a partir de um vídeo, o bloco mostra o intervalo: *Primeiro frame*
e *Frames (limite)* (300 por padrão). Os frames do intervalo que têm caixas sem máscara são os key frames; cada caixa
é o prompt do objeto do seu track (uma caixa sem track ganha um track id novo) e o SAM 2.1 de vídeo segue o objeto
pelos frames seguintes do intervalo. Cada frame recebe uma pré-anotação por objeto, com o track id, para revisar
como as outras. Um frame em que o track já tem um objeto (a máscara de uma pessoa, por exemplo) ou que uma pessoa
revisou como sem objetos fica como está. É o mesmo job, na mesma fila, com o mesmo botão de parar.

### Próximas imagens: o que anotar primeiro

Em *Anotações*, aba *Próximas imagens*, fica o ciclo de aprendizado ativo:

1. **Próximas imagens para anotar.** Escolha a pré-anotação cuja incerteza ordena as imagens (ou *Nenhuma: só
   diversidade*, na primeira rodada, antes de existir um modelo), a estratégia, a diversidade e quantas imagens.
   Estratégias: em classificação, *Entropia* (padrão), *Diferença entre as duas primeiras* (as duas classes mais prováveis estão próximas) e
   *Menor confiança*; em detecção, keypoints e instâncias, *Confiança média das caixas* (padrão), *Confiança
   mínima das caixas* e *Desacordo na contagem* (quantos objetos existem depende do limiar); em segmentação
   semântica, *Confiança média dos pixels*. Regressão não tem confiança: só a diversidade escolhe.
   A diversidade usa os embeddings do mapa de semelhança (Curadoria): *k-center* pega a cada vez a imagem mais
   distante das já anotadas e das já escolhidas; *Grupos equilibrados* divide as candidatas em grupos e pega a
   mais incerta de cada um. Com uma pré-anotação, a diversidade escolhe entre as 3 × N mais incertas.
   *Sugerir imagens* mostra o batch da mais incerta à menos incerta; clique numa imagem para vê-la.
2. *Começar rodada em Imagens* abre a galeria só com essas imagens, na ordem da sugestão; *Começar rodada no
   FiftyOne* abre uma sessão de edição com elas. As duas guardam o batch como uma **rodada**. Para anotar no CVAT,
   envie essas imagens como uma task nova (uma imagem fica numa só task).
3. **Revisão assistida**: *Revisar em Imagens, menor confiança primeiro* abre as imagens pré-anotadas que
   aguardam revisão, a de menor confiança primeiro.
4. **Rodadas**: cada rodada com o modelo usado e a métrica dele, quantas das imagens já foram anotadas e o modelo
   salvo depois dela, com a métrica e a diferença. Anote, crie uma versão nova, treine, salve o modelo e
   pré-anote de novo: a próxima rodada usa o modelo novo.

A pré-anotação guarda a confiança de cada imagem a partir desta versão; uma pré-anotação mais antiga precisa
rodar de novo para ordenar as imagens. Detalhes: [ACTIVE_LEARNING.md](ACTIVE_LEARNING.md).

**Projeto de regressão.** Um modelo de regressão salvo sugere os **valores** das imagens: em *Pré-anotar*,
escolha o modelo, a task e as imagens (*Sem valores*, ou as que ainda têm valores sugeridos); nos ajustes só se
escolhem os alvos (um valor não tem confiança). Um valor dado por uma pessoa nunca é trocado: o modelo preenche
só os alvos sem valor, e refazer troca só os valores sugeridos. Na tela *Imagens*, cada valor sugerido aparece
tracejado, com o nome do modelo, e dois botões: aceitar e rejeitar; clicar no valor permite corrigi-lo (Enter
salva o seu valor). Em *Para revisar*, *Revisar sugestões* abre a galeria filtrada pela task, *Aceitar como
estão* aceita todos os valores sugeridos da task e *Rejeitar* remove todos (os valores dados por pessoas ficam).
Uma imagem com algum valor sugerido conta como *a revisar* e só os valores dados ou aceitos entram num treino.

Sem nenhum treino ainda, dá para começar com um **modelo público**: em *Modelos*, *Adicionar
modelo público*, escolha um modelo treinado no COCO (detecção ou keypoints) e diga qual
categoria dele vira cada classe do projeto (a tela sugere quando os nomes batem, também em português:
`gato` para `cat`, `cachorro` para `dog`). Ele aparece
como mais um modelo e pode ser usado em *Pré-anotar* (o modelo salvo ou o modelo público).
Os pesos são baixados a cada uso, numa pasta temporária apagada no fim; é preciso internet.
Para detecção há também modelos de **vocabulário aberto** (OWL-ViT, OWLv2 e Grounding DINO): eles procuram as
classes do projeto pelo nome, como estão escritas, sem treino e sem ligar categorias. As classes escolhidas em
*Pré-anotar* são o texto procurado; nomes em inglês funcionam melhor, e cada um começa da confiança calibrada para ele
(0,1 no OWL-ViT, 0,25 no OWLv2 e 0,3 no Grounding DINO), mostrada no formulário como valor sugerido. TTA e tiles funcionam como nos outros detectores. Os pesos vêm do Hugging Face Hub só
quando a pré-anotação começa, e o `transformers` é instalado no ambiente de treino no primeiro uso.
Nos ajustes de *Pré-anotar*, um modelo de vocabulário aberto tem um **texto de busca** para cada classe escolhida,
o nome dela por padrão. Dá para descrever melhor o que procurar (`traffic light` → `a traffic light on a pole`)
e escrever vários textos para a mesma classe, separados por vírgulas ou linhas. Os objetos encontrados recebem
sempre a classe, nunca o texto. Os textos ficam registrados na pré-anotação e salvos com o modelo, então a
próxima execução começa deles.
O **YOLO-World** (S e M, do Ultralytics) também é de vocabulário aberto e é bem mais rápido: as classes são
codificadas uma vez pelo text encoder CLIP e o modelo roda como um detector YOLO, com TTA e tiles. Como o
Ultralytics tem a licença AGPL-3.0, ele só pode ser adicionado (e pré-anotar) depois do mesmo aceite da licença
pedido pelos modelos YOLO do treino; a janela de *Adicionar modelo público* avisa e abre esse aceite. O
`ultralytics` e o pacote CLIP são instalados no ambiente de treino no primeiro uso, e os pesos (com os do CLIP,
cerca de 340 MB) são baixados na pasta temporária de cada pré-anotação.
Num projeto de **classificação**, os modelos públicos são redes do catálogo de treino com os pesos do
**ImageNet-1k**: MobileNetV3 Large, ResNet-50 e EfficientNetV2-S do torchvision, e EfficientNet B0, ConvNeXt T e
ViT B/16 do timm (do mais leve ao mais preciso). Cada imagem recebe a classe ligada à categoria mais provável
entre as 1000 do ImageNet (`goldfish`, `tabby`, `pickup`...); se essa categoria não estiver ligada a nenhuma
classe, a imagem fica sem rótulo. Com tantas categorias, cada classe tem um campo de **busca**: digite parte do
nome (`cat`, `truck`) e a lista mostra só as que batem; Enter adiciona a primeira. A janela mostra a licença
antes de adicionar: código BSD-3 (torchvision) ou Apache-2.0 (timm), e os termos do ImageNet, que são para
pesquisa e ensino não comerciais (confira antes de um uso comercial).
Num projeto de **segmentação**, há o **Mask R-CNN ResNet-50 v2** (torchvision, COCO, 80 categorias), que dá uma
máscara por objeto, e, para máscaras por classe, redes semânticas do catálogo de treino com os pesos do
torchvision treinados num subconjunto do COCO com as **20 categorias do Pascal VOC** (`person`, `car`, `cat`,
`dog`, `diningtable`...): LR-ASPP MobileNetV3 (leve), DeepLabV3 MobileNetV3 (médio) e DeepLabV3 ResNet-50 (o mais
preciso). O fundo e as categorias sem classe ligada ficam de fora; cada região de uma categoria ligada vira um
polígono da classe, como num modelo de segmentação treinado. A janela mostra o mAP das máscaras (Mask R-CNN) ou o
mIoU (semânticas) e a licença: código BSD-3 do torchvision e pesos treinados no COCO (confira os termos do COCO
antes de usar os rótulos num produto). Para dar máscara às caixas já desenhadas, use *Máscaras a partir das
caixas* (SAM 2.1).

Um modelo treinado em **outro lugar** (por exemplo no projeto de pesquisa separado, num notebook ou por um
colega) também pode pré-anotar: em *Modelos*, *Enviar modelo próprio*. É a ponte para os modelos treinados fora
do ActiveLabel. Aceita um checkpoint ou `state_dict` PyTorch de uma arquitetura do catálogo (`.pt`, `.pth`,
`.ckpt`, `.safetensors`), um YOLO `.pt` do Ultralytics (detecção, keypoints, classificação, segmentação ou
caixas orientadas, OBB), um `.onnx` (exportado pelo Ultralytics ou pelo ActiveLabel, a saída crua de um YOLO, um
detector no estilo torchvision ou uma rede de uma saída só, reconhecidos pelo formato das saídas) ou um modelo do
Hugging Face (um `.zip` da pasta, com `config.json` e pesos `.safetensors`, ou o id no Hub), de até 2 GB. As caixas
orientadas viram polígonos de quatro pontos, por isso um modelo OBB só é aceito num projeto de segmentação.
Informe a licença dos pesos e a origem (quem treinou, com quais dados). O ActiveLabel confere o modelo em 4 imagens do projeto: o cartão mostra o
que ele encontrou ou o que falta escolher em *Configurações* (tipo de modelo, arquitetura, categorias na ordem das
saídas, entrada e a ligação das categorias às classes, como num modelo público). Depois de conferido, com uma
categoria ligada e a licença informada, ele aparece em *Pré-anotar*.

O arquivo é tratado como não confiável: o ActiveLabel nunca o executa; o ambiente de treino abre só os pesos
(`torch.load(weights_only=True)`, safetensors, onnxruntime, ou `transformers` sem código remoto), e um `.zip` só
pode ter arquivos JSON, de texto e `.safetensors`. Detalhes, formatos aceitos e o que ainda não é aceito:
[PREANNOTATE.md](PREANNOTATE.md) (Your own model).

### Atividades

As tarefas demoradas (análise, envio, sincronização, treinamento, exportação, pré-anotação)
aparecem numa pequena pílula no canto inferior direito da página do projeto; ela abre um cartão com
progresso, *Parar* e *Ver resultado*. Um sucesso some sozinho; uma falha fica vermelha até ser aberta ou
dispensada no ×; as atividades concluídas ficam no histórico. Trabalho pesado (treinamento, pré-anotação,
exportação, análise de curadoria, extração de vídeo) roda um por vez em cada dispositivo (CPU, cada GPU);
os outros esperam numa fila global, que sobrevive a um reinício. *Fila de jobs*, na barra lateral de
qualquer página (atalho Alt+Q), mostra numa tabela o trabalho pesado de todos os projetos que roda ou espera:
o job e o projeto, o estado (com a posição na fila), o progresso, o tempo (há quanto tempo roda e quanto
falta, ou quando começa) e *Cancelar*.

Mais: [ARCHITECTURE.md](ARCHITECTURE.md) (arquitetura, modelo de dados e fluxos, em inglês),
[DESIGN.md](DESIGN.md) (dados em disco e API HTTP, em inglês),
[TROUBLESHOOTING.md](TROUBLESHOOTING.md) (solução de problemas, em inglês; a versão em português é a seção [Solução de problemas](#solução-de-problemas) deste guia),
[DEVELOPMENT.md](DEVELOPMENT.md) (guia de quem desenvolve, em inglês) e
[RELEASING.md](../RELEASING.md) (como uma versão é publicada, em inglês).

## Configuração

| Variável | Padrão | O que faz |
| --- | --- | --- |
| `ACTIVELABEL_WORKSPACE` | `~/.activelabel` | Onde ficam projetos, imagens e anotações; um servidor por workspace (um segundo `serve` nele para com uma mensagem) |
| `ACTIVELABEL_LANG` | `en` | Idioma padrão da interface (`en` ou `pt`) |
| `ACTIVELABEL_IMPORT_ROOT` | (desligado) | Pasta desta máquina cujas subpastas podem ser importadas pelo caminho (só pela API, sem botão na interface) |
| `ACTIVELABEL_ALLOWED_HOSTS` | (nenhum) | Outros nomes, separados por vírgula, em que o servidor responde, por exemplo o nome desta máquina na rede local ao servir com `--host` |
| `ACTIVELABEL_QUEUE_CPU` | `1` | Trabalhos que podem rodar ao mesmo tempo na faixa do processador da fila de trabalho (vazio, inválido ou menor que 1: 1) |
| `ACTIVELABEL_QUEUE_GPU` | `1` | Trabalhos que podem rodar ao mesmo tempo em cada faixa de GPU (`cuda:N`, `mps`) da fila de trabalho (vazio, inválido ou menor que 1: 1) |
| `ACTIVELABEL_MAX_UPLOAD_MB` | `20480` | Maior corpo de pedido, em MB (envio de imagens, vídeo, pesos): um maior recebe HTTP 413 `body_too_large` antes de qualquer gravação, e um maior que o espaço livre em disco HTTP 507 `not_enough_disk` (vazio, inválido ou menor que 1: 20480) |
| `ACTIVELABEL_KEYRING_SERVICE` | `activelabel` | Nome do serviço em que a senha ou o token do CVAT fica no cofre de senhas do sistema; um segundo servidor com outro nome guarda o seu próprio login para o mesmo endereço |

O endereço e o usuário do CVAT ficam em `<workspace>/tools.json`; senhas e tokens só no chaveiro
do sistema.

O servidor não tem login; por isso só atende chamadas feitas ao próprio endereço (`127.0.0.1`,
`localhost`, `[::1]` ou o endereço de `--host`, com a porta dele), e uma alteração vinda de uma página do
navegador só é aceita se vier das páginas dele mesmo. O resto recebe HTTP 403 (`host_not_allowed`,
`origin_not_allowed`). Um script (`curl`, Python `requests`) não envia `Origin` nem `Referer` e funciona
normalmente usando o endereço do servidor, por exemplo `http://127.0.0.1:8090/api/projects`. Para usar
outro nome, inclua-o em `ACTIVELABEL_ALLOWED_HOSTS`.

## Solução de problemas

Cada item é um sintoma, a causa e o que fazer. Um erro da API HTTP traz um `code` (a interface mostra o texto
traduzido); o código aparece onde existe. A versão em inglês, com os mesmos casos, é
[TROUBLESHOOTING.md](TROUBLESHOOTING.md). As variáveis `ACTIVELABEL_*` estão em [Configuração](#configuração).

### Instalar e iniciar

#### `pip` recusa instalar ("requires a different Python")

*Causa:* o ActiveLabel precisa de Python 3.12 ou mais
novo. *Solução:* confira com `python --version`, instale o Python 3.12+, crie o ambiente virtual com ele
(`python -m venv .venv`) e instale de novo.

#### `pip` não baixa (atrás de proxy, ou sem internet)

*Solução:* o `pip` lê as variáveis padrão do shell: defina
`HTTPS_PROXY` (e `HTTP_PROXY`) com o endereço do proxy, ou `PIP_INDEX_URL` com o índice da sua rede, e instale de
novo. O ambiente de treino também é instalado pelo servidor com `pip`, a partir do ambiente em que o servidor
roda: inicie o servidor num shell com as mesmas variáveis. `PIP_INDEX_URL` não muda de onde vem o PyTorch (sempre o
índice do PyTorch, ou a pasta de wheels no modo offline). Sem internet: [Modo offline](#modo-offline).

#### A instalação pegou versões que não funcionam juntas

*Causa:* sem `-c`, o `pip` toma as versões mais novas que o
`pyproject.toml` permite. *Solução:* `python -m pip install -e . -c requirements-constraints.txt`.

#### O comando `activelabel` não é encontrado

*Causa:* o ambiente virtual não está ativo. *Solução:* ative-o, ou use
o lançador do repositório (`activelabel.cmd serve --open` ou `./activelabel.sh serve --open`).

#### A porta 8090 está ocupada

*Causa:* outro programa (ou outro ActiveLabel) escuta nela, e o servidor para ao
iniciar e diz que a porta está em uso (código de saída 1). *Solução:* `activelabel serve --port 8091`, ou pare o programa que
usa a 8090 (confira o que ele é antes de pará-lo).

#### "O workspace … já está em uso" (`workspace_in_use`)

*Causa:* um servidor por workspace: um segundo
`activelabel serve` no mesmo workspace sobrescreveria os arquivos do primeiro e pararia os treinos dele. A mensagem
traz a pasta, o endereço e o processo do servidor que o segura, e o `serve` sai com código 1. *Solução:* abra o
endereço da mensagem (o servidor já está rodando), ou pare esse servidor, ou inicie este em outro workspace
(`ACTIVELABEL_WORKSPACE=<pasta> activelabel serve`). O bloqueio é o arquivo `<workspace>/server.lock`, mantido pelo
sistema operacional enquanto o servidor roda: é liberado quando ele termina, mesmo depois de uma queda, então um
arquivo que sobrou não impede o próximo início e não deve ser apagado à mão.

#### "O workspace foi escrito por uma versão mais nova" (`workspace_newer`)

*Causa:* o workspace foi usado por um
ActiveLabel mais novo; este perderia os campos que não conhece, então recusa abri-lo, sem alterar nada. *Solução:*
atualize o ActiveLabel (de uma release: `python -m pip install -U <URL do wheel mais novo>`, como no README, *Install*; num clone: `python -m pip install -U -e .` depois de `git pull`), ou use outro workspace.

#### A página responde 403 (`host_not_allowed`, `origin_not_allowed`)

*Causa:* o servidor só responde no próprio
endereço (`127.0.0.1`, `localhost`, `[::1]` ou o de `--host`, com a porta); outro nome recebe `host_not_allowed`, e
uma alteração enviada por página de outro site recebe `origin_not_allowed`. *Solução:* abra
`http://127.0.0.1:<porta>`; para outro nome, inclua-o em `ACTIVELABEL_ALLOWED_HOSTS`.

#### Outras máquinas não abrem o servidor, ou recebem 401 `token_required`

*Causa:* por padrão o servidor escuta
só em `127.0.0.1`. Com outro `--host` (`0.0.0.0`, o endereço de uma placa de rede) ele escuta na rede e cria um token
de acesso para aquela execução; um pedido de outra máquina sem o token recebe HTTP 401 `token_required`. O serviço
não tem login. *Solução:* inicie com `activelabel serve --host 0.0.0.0` e abra, na outra máquina, o endereço
mostrado ao iniciar: `http://<máquina>:<porta>/?token=...`. A primeira visita grava um cookie `HttpOnly` e
`SameSite=Strict` e tira o token do endereço. O token fica só na memória: uma nova execução cria outro, e o
endereço antigo deixa de valer. Este computador não precisa de token. Se o nome da máquina receber
`host_not_allowed`, inclua-o em `ACTIVELABEL_ALLOWED_HOSTS`. Use `--host` só numa rede confiável.

#### Um envio falha: 413 `body_too_large`, 507 `not_enough_disk`

*Causa:* um corpo de pedido acima de
`ACTIVELABEL_MAX_UPLOAD_MB` (padrão 20480) recebe 413; um maior que o espaço livre do workspace ou da pasta
temporária (menos uma reserva para o sistema) recebe 507; ambos respondem antes de gravar. *Solução:* envie menos
arquivos por vez, aumente `ACTIVELABEL_MAX_UPLOAD_MB` ou [libere espaço](#liberar-espaço-em-disco).

#### Importar uma pasta pelo caminho responde `import_path_off`

*Solução:* defina `ACTIVELABEL_IMPORT_ROOT` com a
pasta cujas subpastas podem ser importadas e reinicie o servidor. Envios pelo navegador não precisam disso.

### O ambiente de treino

Treino, pré-anotação, exportações e outros jobs pesados rodam num ambiente Python separado, criado no primeiro uso em
`<workspace>/training/env` (no Windows, numa pasta curta em `%LOCALAPPDATA%` quando o caminho do workspace é longo;
a escolha fica em `<workspace>/training/env.json`). Ele precisa de internet na primeira vez (ou do
[modo offline](#modo-offline)).

#### O ambiente não é criado, ou um pacote não instala

*Causa:* o erro nomeia o passo que falhou e termina com
`Details in <workspace>/training/install.log`; os motivos usuais são falta de conexão, proxy, disco cheio ou caminho
longo. *Solução:* abra `<workspace>/training/install.log`: ele tem a saída completa de cada comando, e as últimas
linhas dizem o que o `pip` não conseguiu fazer. Passando de 2 MB ele vira `install.log.1` e começa outro, então olhe
nos dois. Sem conexão ou com proxy: inicie o servidor num shell com `HTTPS_PROXY` (e `HTTP_PROXY`) ou
`PIP_INDEX_URL` definidos (o servidor repassa o ambiente dele ao `pip`) e rode de novo. Sem conexão nenhuma:
[Modo offline](#modo-offline). Um ambiente pela metade é removido quando a criação falha, e a próxima execução tenta
de novo.

#### Sem espaço para os pacotes de treino (`train_env_no_space`)

*Causa:* antes de criar o ambiente ou instalar
algo, o espaço livre onde ele fica é comparado com uma estimativa dos pacotes que faltam (vários GB para o PyTorch
com CUDA); pouco espaço para a execução antes de qualquer download, e a mensagem dá os MB necessários e livres.
*Solução:* [libere espaço](#liberar-espaço-em-disco) ou mova o workspace para outro disco.

#### Caminho longo demais no Windows (`path_too_long`)

*Causa:* o Windows recusa caminhos de mais de 260
caracteres. O ambiente vai para uma pasta curta em `%LOCALAPPDATA%` quando o caminho do workspace é longo, mas se
esse também for longo, ou o Windows recusar um caminho ao instalar ou baixar (`WinError 206`), a execução falha com
`path_too_long`. *Solução:* mova o workspace para um caminho mais curto (por exemplo `C:\activelabel`, com
`ACTIVELABEL_WORKSPACE`) ou ative os caminhos longos no Windows, e rode de novo.

#### Modo offline

Para um computador sem internet ou uma rede que bloqueia downloads: inicie o servidor com
`ACTIVELABEL_OFFLINE=1` (`1`, `true`, `yes` ou `on`). Os workers passam a não usar a rede (o Hugging Face e o
Ultralytics ficam offline) e o `pip` instala só de uma pasta de wheels (`--no-index --find-links`):
`<workspace>/training/wheels`, ou a pasta de `ACTIVELABEL_WHEELS`. Coloque ali, antes da primeira execução, os wheels
dos pacotes de treino com as dependências deles, para o Python e o sistema daquele computador. Os pesos
pré-treinados já precisam estar no [cache de pesos](#os-pesos-não-baixam-weights_download_failed); um modelo cujos
pesos não estão lá não pode ser usado. Erro `offline_wheels_missing`: o modo offline está ligado e a pasta de wheels
não existe; crie-a e coloque os wheels, ou aponte `ACTIVELABEL_WHEELS` para a pasta deles. *Configurações*, seção
*Pesos e cache*, cartão *Pesos pré-treinados*, avisa quando o modo offline está ligado.

#### Os pesos não baixam (`weights_download_failed`)

*Causa:* cada run, pré-anotação ou exportação baixa os pesos
pré-treinados do modelo, e o download falhou (sem internet, proxy ou servidor recusou); por padrão os pesos são
apagados ao fim do job, e o próximo baixa de novo. *Solução:* confira a conexão e as variáveis de proxy e rode de
novo, ou comece do zero (sem pesos pré-treinados). Para baixar uma vez e guardar, ligue *Guardar os pesos
pré-treinados que forem baixados* em *Configurações*, *Pesos e cache*, cartão *Pesos pré-treinados*
(desligado por padrão): os pesos vão para `<workspace>/training/weights-cache`, o cartão mostra o tamanho, e *Limpar
o cache* os apaga (a API recusa com 409 `busy_training` enquanto um treino, pré-anotação, exportação ou mapa de
similaridade espera ou roda). Rode cada modelo uma vez com conexão; as execuções seguintes, também no modo offline,
não baixam nada.

#### A GPU não é usada

Confira nesta ordem: (1) o dispositivo é escolhido no campo *Dispositivo* do diálogo *Novo treino* (*Automático*, *CPU*, *GPU n*, *GPU da Apple (MPS)*), que lista só os dispositivos deste computador;
*Automático* usa uma GPU CUDA se houver, senão a MPS da Apple, senão a CPU; um dispositivo que o computador não tem
é recusado (400 `device_unavailable`; um nome que não é dispositivo: `device_invalid`). (2) As GPUs NVIDIA são
encontradas com `nvidia-smi`: rode-o num terminal; se falhar, instale ou atualize o driver da NVIDIA. (3) O PyTorch
com GPU só é instalado quando o driver tem um build CUDA do PyTorch fixado; com um driver mais antigo vem o build de
CPU: atualize o driver. (4) Um build de CPU que sobrou de quando não havia GPU é trocado pelo de GPU na próxima
execução, assim que uma GPU com CUDA suportada for encontrada (um download de vários GB): o diálogo avisa, e
`GET /api/training/environment` informa com `build_mismatch`; para refazer do começo,
[remova o ambiente](#recriar-o-ambiente-de-treino). (5) O `run.json` de um run guarda o dispositivo pedido
(`device_choice`) e o que o worker encontrou (`device`). Erro "Nem um batch de 1 imagem cabe na memória da GPU"
(`out_of_memory`): diminua o tamanho da imagem ou treine na CPU.

#### Pedem uma licença (`licence_not_accepted`)

*Causa:* um modelo do catálogo usa um pacote com licença que precisa
do seu aceite (Ultralytics, AGPL-3.0) antes de ser instalado ou usado. *Solução:* aceite quando o diálogo pedir, ou em
*Configurações*, *Licenças aceitas*, onde também dá para revogar.

#### Recriar o ambiente de treino

Para um ambiente quebrado, um pacote na versão errada ou espaço necessário:
*Configurações*, *Componentes*, *Ambiente de treino*, *Remover o ambiente* (API:
`DELETE /api/training/environment` com `{"confirm": true}`; sem isso, 400 `confirm_required`; enquanto um treino,
pré-anotação, exportação ou mapa de similaridade espera ou roda, 409 `busy_training`: espere ou cancele; os workers do SAM no anotador e da busca por texto param antes,
e uma pasta que outro programa ainda segura dá 409 `environment_in_use`: feche-o ou reinicie e remova de novo). Runs,
modelos e projetos não são apagados; o próximo treino, pré-anotação ou exportação cria o ambiente de novo e instala
o que precisa. Apagar a pasta à mão, com o servidor parado, também funciona.

### FiftyOne

#### "O FiftyOne não está instalado" (501 `fiftyone_not_installed`)

*Causa:* o FiftyOne é um extra do pacote; sem
ele o resto funciona, e o que depende dele avisa. *Solução:* o comando da mensagem, que aponta para o wheel da versão em uso
(`python -m pip install "activelabel[fiftyone] @ <URL do wheel>"`; num clone, `python -m pip install -e ".[fiftyone]"`; *Configurações*, *Componentes*, mostra e copia), e reinicie o servidor.

#### O banco do FiftyOne não responde (503 `fiftyone_unavailable`)

*Causa:* o FiftyOne guarda os dados num MongoDB
que ele mesmo inicia, um por máquina, e ele não respondeu; outro programa que usa o FiftyOne na mesma máquina pode
estar com ele. *Solução:* tente de novo; se continuar, feche o outro programa que usa o FiftyOne e reinicie o
ActiveLabel. Os detalhes estão no [log do servidor](#onde-fica-o-log-e-como-relatar-um-problema).

#### O banco do FiftyOne não inicia (503 `fiftyone_db_folder_in_use` ou `fiftyone_db_not_started`)

*Causa:* no primeiro uso o ActiveLabel inicia o banco do FiftyOne (um `mongod`) e tenta uma segunda vez quando ele
não sobe. O mais comum é um `mongod` antigo, deixado por um ActiveLabel fechado à força, ainda usando a pasta do banco:
a mensagem traz o número do processo e a pasta. Quando o servidor termina normalmente (Ctrl+C), o `mongod` que ele
iniciou termina junto. *Solução:* encerre o processo indicado na mensagem (`taskkill` no Windows, ou `kill`) ou
reinicie o computador e tente de novo; não é preciso reiniciar o servidor. Sem processo indicado, reinicie o
ActiveLabel e veja o log do servidor e o log do banco (`mongo.log`, caminho na mensagem).

#### O App do FiftyOne não abre

*Causa:* o App usa a porta 5161 (ou a de `ACTIVELABEL_FIFTYONE_PORT`), passando para a
próxima livre quando está ocupada; uma porta onde o App de outro programa já responde é pulada. Iniciar o App espera
no máximo 2 minutos, e um App que não responde a tempo é descartado e a atividade falha com uma mensagem.
*Solução:* tente de novo; defina `ACTIVELABEL_FIFTYONE_PORT` com uma porta livre; veja o log do servidor. Os links
apontam para `http://localhost:<porta>`: abra-os no computador onde o servidor roda.

### Dados, log e disco

#### Onde ficam os dados e como fazer backup

Tudo fica na pasta do workspace: `~/.activelabel`, ou a de
`ACTIVELABEL_WORKSPACE`. Cada projeto é `<workspace>/projects/<id>/` (imagens, anotações, tasks, versões da divisão
dos dados, runs, modelos), `training/` guarda o ambiente de treino e o log dele, `logs/` o log do servidor (as pastas
estão em [DESIGN.md](DESIGN.md#data-on-disk)). Senhas e tokens não estão nela: ficam no chaveiro do sistema e
precisam ser informados de novo em outro computador. *Backup:* pare o servidor e copie a pasta inteira do workspace
(ou a de um projeto); `training/env` pode ficar de fora, pois é instalado de novo; um servidor rodando está
gravando, então não copie um workspace em uso. *Um projeto para outro workspace:* use [Exportar e importar um
projeto](#exportar-e-importar-um-projeto). *Anotações:* cada alteração que remove ou reescreve anotações faz antes
uma cópia de segurança (as 20 mais novas ficam); elas aparecem em *Cópias de segurança*, no passo *Anotações*, e
qualquer uma pode ser restaurada.

#### Onde fica o log e como relatar um problema

O log do servidor é `<workspace>/logs/activelabel.log` (partes mais
antigas em `.1` a `.4`, viradas aos 5 MB); guarda as mensagens do ActiveLabel, os erros do servidor com o traceback e
os pedidos que alteram dados e as respostas com erro; continua lá depois que o console é fechado. O log do ambiente
de treino é `<workspace>/training/install.log`, e cada run tem o seu `log.txt`. *Baixar diagnóstico*, em
*Configurações*, seção *Workspace*, cartão *Diagnóstico*: um `.zip` com o log do servidor, as versões, a fila, as
atividades, a verificação de integridade dos projetos e o ambiente de treino (log de instalação, registro e
`pip freeze`, e os dados do dispositivo); senhas, tokens e a pasta pessoal ficam de fora. Anexe-o ao relato do
problema (`GET /api/diagnostics`). *Verificar integridade*, também em *Configurações*, confere cada projeto, um de
cada vez, e lista imagens sem arquivo, versões com imagens que saíram e anotações de imagens que não existem; *Ver e
corrigir* abre a aba *Integridade* do passo *Imagens* daquele projeto, onde ficam as correções. Um erro inesperado
do servidor (500 `internal_error`) tem o traceback no log.

#### Liberar espaço em disco

*No projeto:* o botão *Editar*, seção *Armazenamento*, mostra o que o projeto ocupa
(imagens, versões da divisão dos dados, runs, checkpoints, modelos, exportações, cópias de segurança, análises).
*Remover checkpoints de treinos concluídos* pergunta antes e apaga o `last.pt` dos runs concluídos e não salvos como
modelo (eles mantêm o `best.pt` e só perdem o *Retomar*); o `last.pt` de um run que falhou ou foi cancelado é o ponto de
retomada dele e fica, a menos que se marque *Também os pontos de retomada* na pergunta (`confirm_required` pela API sem
`confirm`; `resume_points` inclui esses runs); *Excluir runs não salvos com mais de N dias* (1 a 3650; fora disso, `invalid_days`) apaga os
runs terminados não salvos como modelo, depois de uma confirmação que não pode ser desfeita (`confirm_required` pela
API). Runs na fila, rodando ou salvos como modelo nunca são tocados. A API é `GET /api/projects/{id}/storage`,
`GET …/storage/old-runs?days=N`, `POST …/storage/remove-checkpoints` e `POST …/storage/delete-old-runs`. *No
workspace inteiro:* [remova o ambiente de treino](#recriar-o-ambiente-de-treino) e [limpe o cache de
pesos](#os-pesos-não-baixam-weights_download_failed).

#### Exportar e importar um projeto

*Exportar:* *Editar* do projeto, *Exportar projeto*. Roda como atividade (pode
ser cancelada) e o zip baixa quando fica pronto. O zip tem `format.json`, `package.json` e `project/` (imagens,
anotações, tasks, versões da divisão dos dados, curadoria, o endereço do vínculo com o CVAT e, opcionalmente, os
modelos salvos e os runs terminados); nunca tem cópias de segurança, logs, análises que podem ser refeitas,
checkpoints, um run na fila ou rodando, nem credenciais. O arquivo fica no servidor por algumas horas: depois, 404
`export_gone` (exporte de novo); 409 `export_not_ready` antes de terminar; 404 `export_not_found` quando o servidor
reiniciou. *Importar:* *Importar pacote*, na página *Projetos*. Tudo é conferido antes de gravar, e nasce um projeto
novo (id novo; o nome ganha um número se já existir). Erros (HTTP 400): `package_invalid` (não é um pacote do
ActiveLabel), `package_newer` (feito por uma versão mais nova: atualize o ActiveLabel), `package_path_unsafe` (um
caminho do zip que não é permitido), `package_too_large` (maior do que uma importação aceita) e `not_enough_disk`. Um
pacote de formato mais antigo é migrado. Depois de importar, informe o usuário e a senha do CVAT de novo se o projeto
tinha vínculo: eles não vão no pacote.

#### Exportar e importar um modelo

*Exportar:* passo *Modelos*, *Pacote do modelo (.zip)*, para um modelo treinado no
app (um modelo público ou próprio não pode ser empacotado: 400 `model_not_packable`; sem o arquivo de pesos, 400
`model_file_missing`). *Importar:* passo *Modelos*, *Importar pacote*, com o zip de outro projeto. Erros (HTTP 400):
`package_no_file`, `package_not_a_model` (não é um pacote de modelo), `package_newer`, `package_path_unsafe`,
`not_enough_disk`, `package_model_unknown` (este ActiveLabel não tem esse modelo no catálogo), `package_wrong_task`
(o modelo é de outro tipo de tarefa que o do projeto), `package_classes_mismatch` (faltam classes do modelo no
projeto; a mensagem lista as que faltam e as do modelo: adicione-as ou importe num projeto que as tenha) e
`package_hash_mismatch` (um arquivo não confere com o SHA-256: o pacote está danificado ou foi alterado).

## Licença

Apache License 2.0, veja o arquivo [LICENSE](../LICENSE).
