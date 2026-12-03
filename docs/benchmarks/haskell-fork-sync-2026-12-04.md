# Synchronisation du fork et indexation Haskell — 4 décembre 2026

Branche locale `michelguillaume/chore-sync-upstream-main`. Le commit `c22daa32` fusionne le `main` du fork (`85169c09`) et celui de l’amont (`73cd6e48`). Sur cette base, la CLI indexait zéro symbole dans un module Haskell minimal.

| Commit | Apport |
|---|---|
| `e07b343c` | Fusion de `feat/haskell-support-clean` à `cb157f05`, dont ses quatre correctifs de portée, de visibilité et de preuve des appels. |
| `4f4d2a36` | Fusion de la tête de la PR nº 5, `f63e3f39`. Les deux branches divergent depuis `80b89692`. |
| `3c18ab75` | Validation du résultat de la fusion avant la mise à jour de `main` dans le fork. |
| `5cecee9e` | Lectures bornées dans le résolveur et migration compatible avec les deux historiques de schéma. |
| `857ec058` | Optimisations d’indexation et référence de régression Haskell. |

## Compatibilité

Le résolveur tient compte du propriétaire, du qualificateur et de l’espace de noms d’un export. Il distingue notamment `O.T` de `pattern O.T`. Les règles de portée lexicale et de masquage du fork, ainsi que l’ordre des imports explicites et génériques, sont conservés. Une écriture interrompue garde sa marque de reprise jusqu’à résolution. La migration 18 reconnaît les deux usages de la version 17 et préserve les empreintes Haskell comme la recherche des membres d’objets de l’amont. Les tests couvrent aussi les anciennes versions et deux ouvertures concurrentes.

La CLI a ouvert des copies d’index xmonad effectivement construits avec les deux moteurs d’origine. `sync` a migré les schémas **17 → 18** (branche Haskell) et **10 → 18** (PR nº 5). Elle a signalé dans les deux cas que seuls les fichiers modifiés sont relus. Sur la base de la PR nº 5, les anciens liens persistent après `sync`. **Exécuter `codegraph index`** reconstruit alors le graphe complet. Les deux reconstructions ont donné exactement le même résultat qu’un index neuf.

Sur **xmonad** (`1a875b34`), le graphe final est identique à celui de la branche Haskell. Il contient 1 075 nœuds, 3 228 liens et 3 737 références en attente ou en échec. La PR nº 5 seule avait huit liens de moins. Ils correspondent à des références de fonctions telles que `W.shift` passées comme valeurs. [Révision de xmonad](https://github.com/xmonad/xmonad/tree/1a875b3413e72a766ce2b1d4c39b8f796c1ac311)

Sur **Haskell Language Server** (`c98343b8`), les trois versions ont les mêmes 22 128 identifiants de nœuds. Le résultat conserve tous les liens de la branche Haskell et en ajoute 38, dont 24 appels. Par rapport à la PR nº 5 seule, on compte 840 liens retirés et 228 ajoutés, tous langages confondus. Ces variations sont déjà présentes avant l’optimisation. Par exemple, la branche Haskell laisse en suspens `modLocationFingerprint` sous `ModSummary{..}` quand elle ne peut pas exclure une liaison implicite. Les trois versions affichent les mêmes deux chemins sur trois requêtes HLS et aucun sur les trois requêtes xmonad. Le corpus GHC complet n’a pas été rejoué. [Révision de Haskell Language Server](https://github.com/haskell/haskell-language-server/tree/c98343b869786994a0ece7830910551bd8a0c195)

## Mesures

La façade Haskell recherchait chaque nom exporté dans tous ses imports. Elle interroge désormais l’index par nom ou par qualificateur et ne parcourt que les imports susceptibles de fournir ce nom. La résolution lexicale cherche dans le fichier concerné. Dans l’extracteur, les quatre boucles concernées récupèrent les enfants nommés du nœud en un seul parcours.

Temps d’indexation en millisecondes avec Node 24.18.0 sur macOS ARM64. Comparaison de `5cecee9e` à `857ec058` en mode WASM. Chaque passage utilise une copie neuve du corpus. L’ordre est avant/après, après/avant, avant/après. Le cache disque du système n’est pas purgé. Une suite de tests tournait dans une VM Linux sur le même hôte à 18 cœurs.

| Corpus | Avant, 3 passages | Après, 3 passages | Médiane avant → après | Nœuds / liens |
|---|---|---|---|---|
| Façade de 1 800 noms | 579,4 · 584,1 · 591,6 | 281,7 · 291,9 · 273,2 | **584,1 → 281,7 ms (−51,8 %)** | 1 809 / 1 810 |
| xmonad, 40 fichiers indexés | 565,1 · 535,3 · 533,1 | 520,8 · 523,6 · 534,9 | 535,3 → 523,6 ms | 1 075 / 3 228 |
| HLS, 1 587 fichiers indexés | 6 965,2 · 6 942,2 · 6 848,2 | 6 876,7 · 6 889,2 · 6 746,6 | 6 942,2 → 6 876,7 ms | 22 128 / 44 533 |

Les six exports de graphe par corpus sont identiques octet pour octet, y compris les références en attente ou en échec. Les empreintes de topologie Haskell sont identiques. SQLite signale zéro erreur de clé étrangère et zéro lien orphelin. **La réduction du temps est nette sur la façade.** Les durées se recouvrent sur xmonad et HLS.

Le corpus généré `haskell/functions` à 0,3, 1,2 et 3,9 Mo a également produit des graphes identiques à chaque taille, avec le noyau natif disponible puis avec `CODEGRAPH_KERNEL=0`. La comparaison a porté sur 8 968, 35 552 et 113 744 lignes de sortie avec `scripts/benchmarks/large-files/compare-graphs.mjs`. Haskell utilise sa grammaire WASM dans les deux configurations.

Pour reproduire la façade, créer les trois fichiers ci-dessous dans un dossier vide, à l’aide de Python. Pour les deux corpus publics, décompresser les révisions citées plus haut dans des dossiers neufs à chaque passage.

```python
from pathlib import Path
names = [f"origin{i}" for i in range(1800)]
Path("Origin.hs").write_text("module Origin where\n" + "\n".join(f"{n} x = x" for n in names))
items = ", ".join(names)
Path("Facade.hs").write_text(f"module Facade ({items}) where\nimport Origin ({items})\n")
Path("Use.hs").write_text("module Use where\nimport Facade\nthroughFacade x = origin0 (origin1799 x)\n")
```

Le banc existant accepte le dossier du moteur compilé, la copie du corpus, le fichier JSON de résultat et un fichier d’options contenant `queries` et `skipSyncEdits: true`.

```sh
CODEGRAPH_KERNEL=0 node --liftoff-only scripts/benchmarks/haskell-corpus.cjs "$engine" "$corpus" "$result" "$options"
node scripts/dump-graph.mjs "$corpus"
```

## Validation

- macOS ARM64, Node 24.18.0. `npm ci`, `npm run build:kernel`, `npm run build` et `npm pack --dry-run --json` réussissent. L’archive inclut la CLI, la grammaire Haskell et sa licence.
- `npm test -- haskell reexport-traversal source-budget source-bounds-audit git-index-currency flow-tokens named-symbol-flow migration-concurrent-opens migrations-synthesis bounded-source resolution-file-read --maxWorkers=3` réussit avec 695 tests dans 38 fichiers, dont les 19 suites modifiées ou ajoutées par la PR nº 5.
- `npm test -- --maxWorkers=4` réussit sur macOS avec 14 362 tests réussis, deux échecs attendus et 64 tests ignorés. La première passe avait relevé six échecs dans les lectures de sources et la migration concurrente.
- `node scripts/regression/gate.mjs <dist>` réussit sur 175 projets et 172 cas de croissance en 5,2 minutes. Le script a tourné dans un clone isolé disposant du tag de référence `v1.6.5`, en chargeant la compilation du workspace. Seul le cas Haskell a été ajouté aux résultats attendus.
- Linux ARM64, Debian Bookworm, Node 22.23.3 et npm 10.9.9. Dans un conteneur `docker run --rm --init` sous l’UID 1000, les commandes du workflow `npm ci`, `npm run build`, `npm test -- --maxWorkers=2`, `npm pack --dry-run` et les vérifications Git ont toutes réussi. Vitest compte 13 162 tests réussis, deux échecs attendus et 1 034 ignorés. Ce lancement utilise le repli WASM, le noyau natif ayant été exercé sur macOS.
- Le premier conteneur Debian, lancé sous root sans `zip`, avait échoué sur deux tests de création d’archives et un test de propriétaire de socket. La passe finale utilise `zip` et un utilisateur ordinaire. Le runner GitHub Actions et Windows n’ont pas été exécutés.

Le binaire `node dist/bin/codegraph.js` a été exercé de bout en bout avec `init --yes --local-only`, `explore`, `callers`, deux `sync`, `index` et `status`. Une façade changeant de `Token(..)` à `Token` retire le lien vers le constructeur tout en conservant l’appel à `renderToken`. Restaurer la façade puis reconstruire restitue le même graphe. La requête `renderNumber renderToken unwrapValue` affiche les trois fonctions dans l’ordre.

Une deuxième fixture a interrompu une écriture en cours par un déclencheur SQLite sur la 2 101ᵉ déclaration générée. La CLI `sync` est sortie avec le code 1 et a laissé la marque `store_incomplete`. Une nouvelle invocation de `sync`, après retrait du déclencheur, a livré un graphe identique octet pour octet à celui d’un `init` neuf.

Le workflow était lié à la PR amont nº 1337, fermée, et poussait `main` avant la validation. Le nouveau workflow cible exclusivement le fork. Six scénarios ont exécuté les blocs shell du YAML avec des dépôts Git locaux et un substitut à npm. Les deux arrivées de commits amont (avance rapide et fusion de branches divergentes) vérifient puis avancent `main`. Une révision déjà intégrée ne lance aucune validation. Un conflit, un échec des tests ou une avancée concurrente du fork empêchent l’écriture de notre résultat. Les commandes npm ont aussi été exécutées sur le projet réel.

Les fixtures locales ont été lancées avec `python3 /tmp/boxfish-hs/workflow-fixtures.py`, `cli-check.py`, `cli-recovery.py` et `cli-migrate.py` dans le même dossier temporaire. Les références en ligne ont été vérifiées en lecture avec `git ls-remote` et `gh pr view`.

Le dépôt réserve les opérations de publication à l’utilisateur dans `AGENTS.md`. Aucun workflow distant déclenché, aucune publication. La PR nº 5 et les branches sources conservent leurs références d’origine.
