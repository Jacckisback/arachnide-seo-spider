# Crawler un site enregistré sur votre ordinateur

Auditez un site **avant sa mise en ligne** : export statique, aperçu décompressé envoyé par une agence, maquette, site généré par Astro, Hugo, Eleventy ou tout générateur de site statique. Aucun serveur web à installer : donnez à Arachnide le fichier HTML de départ, sous macOS, Windows ou Linux.

## Démarrage rapide

Prenons un aperçu décompressé dans un dossier `Café du port (2)` de vos téléchargements, avec `Home.html` comme page d'accueil :

```text
Café du port (2)/
├── Home.html          ← point de départ
├── Menu été.html
└── site/
    ├── index.html
    └── team/index.html
```

Saisissez le chemin dans le champ URL de l'application, ou passez-le à la ligne de commande :

| Système | Chemin | URL `file://` (telle que l'affiche le navigateur) |
|---|---|---|
| macOS | `/Users/alex/Downloads/Café du port (2)/Home.html` | `file:///Users/alex/Downloads/Caf%C3%A9%20du%20port%20(2)/Home.html` |
| Linux | `/home/alex/Téléchargements/Café du port (2)/Home.html` | `file:///home/alex/T%C3%A9l%C3%A9chargements/Caf%C3%A9%20du%20port%20(2)/Home.html` |
| Windows | `C:\Users\alex\Downloads\Café du port (2)\Home.html` | `file:///C:/Users/alex/Downloads/Caf%C3%A9%20du%20port%20(2)/Home.html` |

Toutes les formes sont acceptées, **encodées ou non** :

- une URL `file://` copiée depuis la barre d'adresse du navigateur, avec `%C3%A9` pour `é` et `%20` pour les espaces, ou saisie avec les accents et les espaces tels quels ;
- un chemin absolu, avec espaces, accents et parenthèses tels quels (sans guillemets dans l'application ; entre guillemets en ligne de commande) ;
- `~/…` pour votre dossier personnel, `./…` ou `../…` relatifs au dossier courant (ligne de commande) ;
- un dossier au lieu d'un fichier : son `index.html` sert de page de départ ;
- sous Windows, `C:\…`, `C:/…` et les partages réseau (`\\serveur\partage\…`) ;
- sous macOS, les accents sous leurs deux formes Unicode (composée ou décomposée, comme le Finder les écrit parfois).

```bash
# macOS / Linux
node src/cli.mjs "$HOME/Téléchargements/Café du port (2)/Home.html" --report --lang fr
node src/cli.mjs "file:///home/alex/T%C3%A9l%C3%A9chargements/Caf%C3%A9%20du%20port%20(2)/Home.html" --csv

# Windows (PowerShell ou cmd)
node src\cli.mjs "C:\Users\alex\Downloads\Café du port (2)\Home.html" --report --lang fr
```

Avec le serveur MCP local (Claude Code, Claude Desktop), demandez à Claude de « crawler /Users/alex/Downloads/Café du port (2)/Home.html » : le paramètre `url` de `arachnide_crawl` et `arachnide_start_crawl` accepte les mêmes formes.

## Ce qui est crawlé : le dossier de la page de départ, jamais au-dessus

Le crawl couvre **le dossier qui contient la page de départ et tous ses sous-dossiers**, rien d'autre. Dans l'exemple : `Home.html`, `Menu été.html`, `site/…`. Jamais `Téléchargements/`, jamais les dossiers voisins, quels que soient les liens des pages :

- un lien qui remonte au-dessus du dossier (`../../autre/page.html`) reste dedans, comme sur un serveur web dont ce dossier serait la racine : il désigne un fichier qui n'y existe pas et ressort en **404** ;
- de même pour une remontée encodée (`%2e%2e/`, `..%2f`, `..%5c`) et pour un **lien symbolique** du dossier qui pointe à l'extérieur ;
- les liens `file://` écrits dans les pages (`file:///etc/passwd`, `file:///C:/…`) ne sont jamais suivis.

Pour auditer un ensemble plus large, partez d'une page du dossier parent.

## Fonctionnement

Le moteur audite les sites en HTTP : codes de statut, en-têtes, `robots.txt`, sitemaps, redirections, rendu JavaScript. Pour appliquer exactement les mêmes contrôles à un site local, Arachnide sert son dossier **sur votre ordinateur seulement** (`127.0.0.1`), le temps du crawl, en lecture seule :

- le rapport affiche des adresses comme `http://127.0.0.1:48123/Home.html` ; le dossier est rappelé en haut de la vue d'ensemble de l'application et dans la sortie de la ligne de commande, et enregistré avec le crawl (`meta.localRoot`, `meta.localStart`) ;
- le port est dérivé du dossier : **le même dossier a toujours les mêmes adresses**, deux crawls se comparent donc, et un crawl interrompu se reprend ;
- un fichier absent est un vrai **404** : liens cassés et images manquantes sont détectés ;
- un lien vers un dossier (`/site/team/`) ouvre son `index.html` ; sans le `/` final, il est redirigé (301), comme le ferait un serveur web ;
- un lien qui commence par `/` (`/css/style.css`) désigne la racine du dossier crawlé, comme une fois le site en ligne (dans un navigateur ouvert en `file://`, il désignerait la racine du disque) ;
- la casse des noms compte sous Linux et, par défaut, pas sous macOS ni Windows, comme sur le disque : un lien écrit `Home.HTML` fonctionne sur un Mac et devient un 404 chez la plupart des hébergeurs Linux. Crawlez sous Linux pour le repérer.

**Non signalés pour un site local** : *Site non sécurisé (HTTP)*, *En-tête HSTS absent* et *HTML non compressé*. Ils dépendent de l'hébergement, pas des fichiers. Tout le reste s'applique : titres, contenu, liens, images, `robots.txt`, sitemaps, `llms.txt`, données structurées, rendu JavaScript…

## Un aperçu en « noindex, nofollow »

Les aperçus et les préproductions portent souvent `<meta name="robots" content="noindex, nofollow">` pour ne pas être indexés par erreur. Arachnide respecte le `nofollow` comme Googlebot : **seule la page de départ est crawlée**. Si vous ne pouvez pas modifier les fichiers, cochez **Paramètres › Inclure / exclure › Suivre les liens nofollow**, ou utilisez `--follow-nofollow` en ligne de commande (`follow_nofollow` pour les agents IA).

Les directives restent signalées (*Pages en noindex*, *Pages en nofollow (meta robots)*), et un avertissement en haut de la vue d'ensemble (et dans la sortie de la ligne de commande) rappelle que le nofollow a été ignoré. L'application mémorise ce réglage : décochez-le avant de crawler un site en ligne.

## Qui peut crawler un chemin local

Un chemin local donne accès à vos fichiers : il n'est accepté que si la demande vient **de votre ordinateur** :

| Point d'entrée | Chemin local |
|---|---|
| Ligne de commande (`node src/cli.mjs`) | accepté |
| Serveur MCP local (`npm run mcp`, stdio : Claude Code, Claude Desktop) | accepté |
| L'application, ouverte sur `http://localhost` / `http://127.0.0.1` | accepté |
| L'application jointe depuis un autre ordinateur (`HOST=0.0.0.0`) | refusé |
| Une page web qui envoie une requête à l'application (requête intersites) | refusé |
| Les agents IA via la passerelle HTTP (`/mcp`, `/api/agent`), même avec un jeton valide | refusé |
| Les crawls planifiés | refusé |

## Limites

- Le **mode liste** (`--list`, `--sitemap`) n'accepte que des adresses web.
- Si le port réservé au dossier est pris par un autre programme, le crawl s'arrête avec un message clair au lieu de changer d'adresses : fermez ce programme, ou l'autre crawl du même dossier.
- Les fichiers sont seulement lus, jamais modifiés.
