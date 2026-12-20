# Spotifast Stream Deck

[Français](#français) · [English](#english)

Independent Stream Deck controls for [Spotifast](https://spotifast.rocks/) on Windows, maintained by NoLife141-Teams.

## Français

Ce plugin contrôle Spotifast depuis un Stream Deck : lecture/pause, précédent/suivant, pochette et morceau, volume, sourdine, favoris, lecture aléatoire, répétition, ouverture de liens Spotify et contrôle par molette sur Stream Deck +.

Il contrôle **Spotifast**, qui doit être installé et connecté à Spotify. Ce n’est pas un contrôleur direct de l’application Spotify officielle.

### Installation et utilisation

1. Installer Spotifast sur Windows et se connecter à Spotify. La lecture nécessite Spotify Premium.
2. Installer Stream Deck 7.1 ou plus récent. Le plugin utilise le SDK Elgato 3.x et nécessite cette version pour ses réglages.
3. Télécharger le fichier .streamDeckPlugin dans les [versions GitHub](https://github.com/NoLife141-Teams/spotifast-streamdeck/releases), puis ouvrir le fichier.
4. Ajouter les actions Spotifast aux touches.
5. Dans **Lire un lien Spotify**, coller un lien Spotify ou une URI `spotify:playlist:…`. Les liens de playlist, d’album, de morceau, d’artiste et d’émission sont reconnus. Un nom facultatif personnalise la touche. Les réglages indiquent immédiatement si le format est reconnu; une saisie invalide est signalée sous le champ. Cette vérification ne confirme pas l’existence du contenu ni sa disponibilité sur ton compte.

La fenêtre de réglages suit la langue de Stream Deck. Le choix **Langue → English / Français** change les réglages et les messages du plugin pour toutes les touches. Les noms de la liste d’actions suivent la langue de Stream Deck.

Lorsque Spotifast est fermé, une touche affichant **Ouvrir Spotifast** lance l’application. Appuyez à nouveau une fois le lecteur disponible pour utiliser la commande habituelle. Les multi-actions conservent leurs commandes explicites.

La détection automatique couvre l’installation Windows standard. Un emplacement personnalisé de `spotifast.exe` peut être indiqué dans les réglages.

Les multi-actions peuvent définir explicitement Lecture/Pause avec la touche icône ou la touche avec pochette, Aléatoire activé/désactivé et Répétition désactivée/contexte. Relancer une multi-action Lecture ou Pause conserve l’état demandé. Sur une touche normale, les deux actions Lecture/Pause basculent toujours la lecture. Favori reste disponible comme touche, mais est exclu des multi-actions. Les commandes en attente sont limitées et les rotations proches dans le même sens sont regroupées.

Les lectures de statut sont espacées de 1,5 seconde après la fin de la lecture précédente, sans rattrapage si Spotifast ralentit. Après un échec, le plugin attend 3, 6, 15 puis 30 secondes entre les tentatives. Une commande, un changement de configuration ou un réveil relance la vérification sans attendre ce délai; après une commande réussie, le statut est vérifié après 250 ms. Les lectures CLI ont un délai d’exécution d’une seconde, les commandes d’écriture gardent cinq secondes et restent sérialisées. Aucune lecture automatique n’est lancée sans touche Spotifast visible.

Dans les réglages d’une touche **Suivant**, cochez **Afficher la pochette du morceau suivant** pour utiliser la file sauvegardée par Spotifast. Cette option est désactivée par défaut. La flèche s’affiche pendant l’actualisation de la file et quand aucune pochette n’est disponible. Si la file est vide, ouvrez le panneau **File d’attente** dans Spotifast.

La touche **Précédent** a sa propre option, **Afficher la pochette du morceau précédent**, également désactivée par défaut. La pochette provient des morceaux observés par le plugin sur l’appareil de lecture actuel. Avant le premier changement de morceau détecté ou après un changement d’appareil, la touche affiche sa flèche.

Chaque touche garde sa flèche directionnelle verte par-dessus la pochette.

### Tester le Stream Deck + sans matériel

`npm run simulator` ouvre un serveur local sur **http://127.0.0.1:4319** avec
quatre molettes, un écran tactile et huit touches. Il utilise le vrai SDK Elgato
et le code du plugin avec un lecteur fictif. Les gestes, les scénarios et les
limites du rendu sont détaillés dans le [guide du simulateur](docs/streamdeck-plus-simulator.md).

### État de la version

[La version stable 0.3.8](releases/v0.3.8.md) utilise Node.js 24, fourni par Stream Deck 7.1 ou plus récent. Les touches et les réglages existants restent compatibles.

La version **0.3.2 bêta** ajoute l’action d’encodeur **Multimedia**, distincte de **Volume (dial)** : les rotations changent de morceau, l’appui lance ou met en pause et l’écran affiche la pochette, le titre, l’artiste, la progression et les commandes tactiles. La rotation de Volume conserve uniquement le réglage du volume. Les essais sur Stream Deck + restent à effectuer. Voir les [notes de version](releases/v0.3.2.md).

La version **0.3.1 bêta** permet de configurer la molette du Stream Deck + pour régler le volume (par défaut) ou changer de morceau : sens horaire = suivant, sens antihoraire = précédent. Les anciens réglages gardent le volume; appui = sourdine et toucher = lecture/pause. Le test sur molette physique reste à effectuer. Voir les [notes de version](releases/v0.3.1.md).

La version **0.3.0 bêta** regroupe les huit lots des PR #18 à #25 : volume absolu, ordre des multi-actions, avance/retour et redémarrage, diagnostics locaux, noms de raccourcis, aperçu des réglages, temps écoulé/progression facultatifs et sélection explicite de l’appareil de lecture. Les identifiants, réglages et affichages par défaut existants sont conservés. Les **225 tests automatisés** et la vérification de l’installateur couvrent Windows avec Node 20 et 22. Les essais physiques de cette version, notamment Stream Deck +, restent **non réalisés**. Voir les [notes de version bilingues](releases/v0.3.0.md) et le [guide des nouvelles commandes](docs/playback-commands.md).

La version **0.2.7 bêta** conserve l’ordre des commandes de sourdine et de volume, réduit les calculs de rendu des longues légendes et évite ceux des légendes masquées. Les réglages restent réactifs lors des changements rapides de touche. Les correctifs passent 130 tests automatisés sur Windows avec Node 20 et 22. Aucun nouveau test sur matériel physique n’a été réalisé pour ces correctifs; les molettes Stream Deck + restent à tester. Les réglages et les identifiants des actions sont conservés.

La version **0.2.6 bêta** fiabilise le démarrage de Spotifast depuis les touches hors ligne, conserve l’ordre des commandes de lecture et annule les téléchargements de pochettes devenus inutiles. Les changements de chemin de l’application et les rotations de volume en attente sont mieux pris en compte. Le démarrage à froid et les boutons ont été vérifiés sur un Stream Deck physique; les molettes Stream Deck + restent à vérifier. Les réglages et les identifiants des actions sont conservés.

La version **0.2.5 bêta** réduit les calculs répétitifs du rendu, compacte les pochettes en 144 × 144 et espace les tentatives hors ligne. Les lectures d'état restent réactives et s'arrêtent sans touche visible. Le cache d'images est borné à huit entrées et 1 Mio; l'installateur inclut les bibliothèques natives nécessaires. Les trois améliorations sont validées ensemble par 96 tests sur Node 20 et 22. Les réglages et les identifiants des actions sont conservés.

La version 0.2.4 fiabilise Lecture/Pause avec pochette dans les multi-actions, vérifie les liens Spotify pendant la saisie et adapte la fréquence de l’animation au contenu de chaque touche. Le compteur affiche sa dernière valeur avant l’arrêt de l’animation. Les identifiants des actions et les réglages sont conservés. Les trois améliorations ont fait l’objet de revues indépendantes; les tests couvrent leurs interactions.

La version 0.2.3 ajoute le défilement des titres et noms d’artistes trop longs sur **Lecture / Pause avec pochette**, ainsi qu’un compteur du temps restant en haut de la touche. Le texte revient progressivement au début, avec un ralentissement aux extrémités et jusqu’à dix images par seconde. Les textes courts restent immobiles. Le compteur se fige en pause et disparaît si la durée est inconnue. Les options **Faire défiler les titres et noms d’artistes longs** et **Afficher le temps restant du morceau** sont activées par défaut et peuvent être désactivées séparément; le compteur peut aussi s’afficher sans les légendes.

**Lecture / Pause (icône)** et **Lecture / Pause avec pochette** contrôlent toutes deux la lecture. La pochette n’a pas de symbole permanent. Après un appui confirmé par le lecteur, un grand symbole s’affiche au centre pendant une seconde : ▶ quand la lecture reprend, ⏸ quand elle se met en pause. Le symbole disparaît progressivement, puis la pochette retrouve son affichage normal. Cette confirmation fonctionne aussi quand les légendes et le compteur sont masqués.

**Favori** affiche un cœur plein quand le morceau est ajouté, et un cœur vide sinon. Les deux états gardent un fond noir.

La pochette affiche par défaut une seule ligne **titre • artiste**, défilante si nécessaire. Son bandeau mesure 18 pixels de haut au lieu de 30, avec un dégradé transparent et un léger contour pour lire les lettres sans masquer autant la pochette. **Disposition du texte** permet de revenir à deux lignes; décocher **Afficher le titre et l’artiste sur la pochette** masque entièrement la légende. La lecture/pause et le compteur restent indépendants de ce choix.

Le temps restant apparaît en haut à droite, en chiffres blancs gras avec un fin contour noir, sans rectangle de fond. La pochette reste visible autour des chiffres.

L’animation s’adapte au contenu : dix images par seconde pour les textes qui dépassent la largeur disponible et pour le symbole Lecture/Pause, une mise à jour par seconde pour un compteur seul en lecture, et aucune boucle d’animation lorsque l’affichage est fixe. En pause, les titres longs continuent de défiler mais un titre court avec un compteur figé reste immobile. Plusieurs touches partagent une seule boucle, avec une fréquence adaptée à chacune.

Version 0.2.2 corrige les constats R01 à R13 : états des boutons synchronisés, multi-actions explicites, conservation des réglages, file de commandes limitée, erreurs localisées, légendes Unicode ajustées et pochettes téléchargées sans bloquer les mises à jour. Les identifiants des actions sont conservés. L’ouverture d’une playlist depuis un lien Spotify a été testée par l’utilisateur. Les tests couvrent Node 20 et 22, les deux langues et le SDK Elgato; la validation du paquet Elgato réussit. Les molettes nécessitent un Stream Deck +; leur fonctionnement physique reste à vérifier sur ce modèle.

## English

This plugin controls Spotifast from a Stream Deck: play/pause, previous/next, track and artwork, volume, mute, favorites, shuffle, repeat, Spotify links, and dial controls on Stream Deck +.

It controls **Spotifast**, which must be installed and signed in to Spotify. It does not directly control the official Spotify desktop app.

### Installation and use

1. Install Spotifast on Windows and sign in to Spotify. Playback requires Spotify Premium.
2. Install Stream Deck 7.1 or newer. The plugin uses Elgato SDK 3.x and requires this version for its settings.
3. Download the .streamDeckPlugin installer from [GitHub Releases](https://github.com/NoLife141-Teams/spotifast-streamdeck/releases), then open it.
4. Add Spotifast actions to your keys.
5. For **Play Spotify link**, paste a Spotify link or a `spotify:playlist:…` URI. Playlist, album, track, artist and show links are recognized. An optional name customizes the key. Settings immediately show whether the format is recognized; invalid input is flagged below the field. This check does not confirm that the content exists or is available to your account.

Settings follow the Stream Deck language. **Language → English / Français** changes the settings and runtime messages for all plugin buttons. Names in the action list follow the Stream Deck language.

When Spotifast is closed, a key displaying **Open Spotifast** launches the application. Press again once the player is available to use the usual command. Multi Actions retain their explicit commands.

Automatic detection supports the standard Windows installation. You can set a custom `spotifast.exe` location in the settings.

Multi Actions can explicitly set Play/Pause with either the icon key or the artwork key, Shuffle on/off, and Repeat off/context. Repeating a Play or Pause Multi Action keeps the requested state. On a regular key, both Play/Pause actions still toggle playback. Favorite remains available as a key but is excluded from Multi Actions. Pending commands are bounded and nearby rotations in the same direction are combined.

Status reads wait 1.5 seconds after the previous read completes, without catch-up polling when Spotifast slows down. After failures, retries wait 3, 6, 15 and then 30 seconds. A command, configuration change or wake-up requests a fresh check without waiting for that delay; successful commands refresh status after 250 ms. Status CLI processes have a one-second execution timeout; writes retain five seconds and remain serialized. No automatic status reads run without a visible Spotifast action.

In a **Next** key’s settings, enable **Show the next track’s artwork** to use Spotifast’s saved queue. This is off by default. The key shows its arrow while the queue updates and when artwork is unavailable. If the saved queue is empty, open the **Queue** panel in Spotifast.

The **Previous** key has its own **Show the previous track’s artwork** option, also off by default. The cover comes from songs the plugin has observed on the current playback device. Before the first detected track change or after switching devices, the key shows its arrow.

Each key keeps its green direction arrow over the artwork.

### Test Stream Deck + without hardware

`npm run simulator` starts a local browser simulator at **http://127.0.0.1:4319**
with four dials, a touch strip and eight keys. It runs the real Elgato SDK and
plugin runtime against a fictional player. See the [simulator guide](docs/streamdeck-plus-simulator.md)
for gestures, scenarios and rendering limitations.

### Version status

[Stable release 0.3.8](releases/v0.3.8.md) uses Node.js 24, included with Stream Deck 7.1 or later. Existing keys and settings remain compatible.

Version **0.3.2 beta** adds a **Multimedia** encoder action separate from **Volume (dial)**: rotation changes tracks, pressing toggles playback, and the touchscreen shows artwork, title, artist, progress and touch controls. Volume (dial) is now dedicated to volume adjustment. Physical Stream Deck + testing remains necessary. See the [release notes](releases/v0.3.2.md).

Version **0.3.1 beta** lets you configure the Stream Deck + dial to adjust volume (the default) or change tracks: clockwise = next, counter-clockwise = previous. Existing settings keep volume; press still mutes and touch still toggles playback. Physical dial testing remains necessary. See the [release notes](releases/v0.3.1.md).

Version **0.3.0 beta** combines all eight lots from PRs #18–#25: absolute volume, ordered Multi Actions, seek/restart, local diagnostics, shortcut names, settings preview, optional elapsed/progress overlays and explicit playback-device selection. Existing identifiers, settings and default appearance are preserved. **225 automated tests** and exact installer verification cover Windows Node 20 and 22. Physical testing of this version, including Stream Deck +, remains **not performed**. See the [bilingual release notes](releases/v0.3.0.md) and [additional playback commands](docs/playback-commands.md).

Version **0.2.7 beta** preserves mute and volume command order, reduces rendering work for long captions and skips hidden-caption shaping. Settings remain responsive during rapid key selection changes. The fixes pass 130 automated tests on Windows with Node 20 and 22. These fixes have not received new physical-device testing; Stream Deck + dials still need hardware testing. Existing settings and action identifiers are preserved.

Version **0.2.6 beta** fixes launching Spotifast from offline keys, preserves playback command order and cancels artwork downloads that are no longer needed. Application-path changes and queued volume rotations are handled more reliably. Cold launch and buttons have been verified on physical Stream Deck hardware; Stream Deck + dials still need hardware testing. Existing settings and action identifiers are preserved.

Version **0.2.5 beta** reduces repeated rendering work, compacts artwork to 144 × 144 and spaces out offline retries. Status reads stay responsive and stop when no key is visible. Encoded image storage is bounded to eight entries and 1 MiB; the installer includes the required native libraries. All three improvements are validated together by 96 tests on Node 20 and 22. Existing settings and action identifiers are preserved.

Version 0.2.4 makes artwork Play/Pause reliable in Multi Actions, checks Spotify links as you type and adapts animation scheduling to each key’s content. The countdown renders its final value before animation stops. Action identifiers and settings are preserved. All three improvements received independent reviews, and tests cover their interactions.

Version 0.2.3 adds scrolling for long titles and artist names on **Play / Pause with artwork**, plus a remaining-time counter at the top of the key. Text returns gradually to the beginning, easing at both ends with up to ten frames per second. Short text stays stationary. The counter freezes when paused and hides when duration is unknown. **Scroll long titles and artist names** and **Show the remaining track time** default to enabled and can be disabled separately; the timer can also appear without captions.

**Play / Pause (icon)** and **Play / Pause with artwork** both control playback. Artwork has no permanent playback symbol. After a press is confirmed by the player, a large symbol appears in the center for one second: ▶ when playback resumes, ⏸ when it pauses. The symbol fades out and the cover returns to its normal display. This feedback also works when captions and the countdown are hidden.

**Favorite** shows a filled heart when the track is saved and an outlined heart otherwise. Both states use a black background.

Artwork defaults to one **title • artist** line, scrolling when needed. Its band is 18 pixels high instead of 30, using a transparent gradient and a thin text outline to keep more artwork visible. **Text layout** can switch back to two lines; unchecking **Show the title and artist on the artwork** hides the caption entirely. Playback controls and the countdown remain independent of this choice.

Remaining time appears at the top right as bold white digits with a thin black outline and no background rectangle. The artwork remains visible around the digits.

Animation adapts to the content: ten frames per second for overflowing text and playback feedback, one update per second for a playing countdown alone, and no animation loop for a stationary display. While paused, long captions continue scrolling, but a short caption with a frozen countdown stays idle. Multiple keys share one loop, with each key updated at its own required rate.

Version 0.2.2 addresses review findings R01–R13: synchronized button states, explicit Multi Actions, preserved settings, bounded command queue, localized errors, fitted Unicode captions and background artwork downloads. Existing action identifiers are preserved. A user has successfully tested opening a playlist from a Spotify link. Tests cover Node 20 and 22, both languages and the Elgato SDK; Elgato package validation passes. Dial controls require a Stream Deck + and still need a hardware test on that model.

## Development / Développement

Node.js 24.0.0 or newer is required. Build the installable plugin on Windows x64;
the installer includes sharp and its Windows x64 native image libraries.

Downloaded JPEG, PNG and WebP artwork is decoded and reduced once to 144 × 144,
with the same central crop as the artwork key, preserved proportions and alpha
for transparent formats. A successful result is cached for one hour; failed
downloads or invalid images are retried after 30 seconds. The cache holds at
most eight entries and 1 MiB of encoded image data. Downloads remain limited to
2 MiB and four seconds; decoding rejects images above 8192 pixels per side or
16 megapixels and processing has a two-second timeout.

Les pochettes JPEG, PNG et WebP sont réduites une seule fois à 144 × 144 après
leur téléchargement, avec le même recadrage central que la touche, sans
déformation et en conservant la transparence des formats compatibles. Le cache
est limité à huit entrées et 1 Mio de données encodées : une heure pour une
pochette valide, 30 secondes pour un échec. Les téléchargements restent limités
à 2 Mio et quatre secondes ; le décodage refuse les images de plus de 8192
pixels par côté ou 16 mégapixels, avec deux secondes au maximum pour le
traitement. La compilation du paquet nécessite Windows x64 et Node.js 24.0.0
ou plus récent. Les bibliothèques natives et leurs licences sont incluses.

```sh
npm ci
npm run build
npm test
npm run validate
npm run pack
```

The installable package is written to `dist/`. Build files are generated in `build/rocks.spotifast.streamdeck.sdPlugin/`.

```sh
node scripts/preview.mjs
```

Open `http://127.0.0.1:4317/?lang=en` or `?lang=fr` to preview settings with a simulated Stream Deck connection. The preview does not send playback commands.

Add `&action=nowplaying` to preview the scrolling and timer settings. Run `node scripts/artwork-preview.mjs` and open `http://127.0.0.1:4318/` for an animated preview at actual key size and twice that size. Its playback controls only affect the preview.

The plugin communicates with the running Spotifast instance through its documented CLI. Artwork is fetched from approved Spotify image hosts. Authentication remains in Spotifast.

This repository contains the controller source, icons and bilingual UI. It does not include personal Stream Deck profiles, Spotify credentials, local logs or machine-specific settings.

Repository / Dépôt : [NoLife141-Teams/spotifast-streamdeck](https://github.com/NoLife141-Teams/spotifast-streamdeck).

## License / Licence

Copyright (c) 2026 NoLife141-Teams.

Ce projet est distribué sous la [licence MIT](LICENSE). La licence du projet et les avis de licence des dépendances sont inclus dans le paquet.

This project is distributed under the [MIT license](LICENSE). The project license and dependency license notices are included in the installer.

Release a new version from its own verified tag; build, test, validate and pack that checkout before uploading the installer. Never replace an older tag to include later fixes.

Pour publier une version, compiler, tester, valider et empaqueter le checkout du nouveau tag. La commande suivante vérifie le tag, les versions, la licence MIT et l’absence de modifications locales avant publication; la CI l’exécute aussi pour les tags de version.

Before publishing, verify the release tag, matching versions, MIT license and clean checkout. CI also runs this check for version tags:

```sh
npm run release:check -- v0.3.0
```

### Candidate validation / Validation des versions candidates

- [Performance baseline / Mesures de référence](docs/PERFORMANCE.md): reproducible synthetic runtime cases and a read-only Windows process sampler; neither substitutes for hardware latency tests.
- [Release qualification / Qualification de livraison](docs/RELEASE-QUALIFICATION.md): Windows Node 24/26 gates, exact installer verification, tag-only publication, and physical-device checklist.
- `npm run package:verify` verifies and smoke-tests the actual packed installer without installing it. Ordinary development must not publish a release, create a version tag or replace an existing installation.
