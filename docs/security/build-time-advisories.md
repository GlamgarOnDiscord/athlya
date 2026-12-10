# Avis de dépendances limités au build

Avis de sécurité connus sur des dépendances que l'on ne peut pas corriger par
un override scopé : soit aucune version corrigée n'est publiée, soit le
correctif n'existe que dans une version majeure que leurs consommateurs
n'acceptent pas encore. Ils arrivent par la chaîne d'outils mobile (Expo CLI,
Metro), le build OpenNext et les outils de test. Aucun n'est exécuté par les
Workers de production, et le seul embarqué dans l'app (`css-what`) n'y est
jamais appelé.

**Dates de réexamen : 2027-01-17 pour `braces`, 2027-03-10 pour les autres** (même échéance que les `ignoreUntil` de
[`osv-scanner.toml`](../../osv-scanner.toml)). À cette date, ou dès qu'une
version corrigée paraît, remplacer l'entrée par un override scopé
(`pkg@<fixed>: ^fixed` dans `pnpm-workspace.yaml`, justifié dans
`scripts/overrides-rationale.json`) et retirer l'ignore OSV.

| Paquet      | Avis                                                                                                                                                                                                                         | Versions touchées | Correctif publié                                                                | Chemin                                                                                                                                                                                                                             | Exposition                                                                                                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `braces`    | [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm)                                                                                                                                                     | `<=3.0.3`         | aucun                                                                           | `react-native` > `@react-native/community-cli-plugin` > `metro` > `micromatch` > `braces`, et `fast-glob` > `micromatch` > `braces` (eslint-config-next, CLI shadcn, ts-morph)                                                     | Build et dev uniquement : Metro et les outils CLI développent des globs écrits dans le dépôt, jamais une entrée utilisateur. Le même paquet arrive aussi par `fast-glob` (eslint-config-next, CLI shadcn, ts-morph), avec la même exposition. |
| `glob`      | [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4), [GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g), [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) | `<14.0.6`         | GHSA-3g3m : glob 13.0.7 (13.x) et 14.0.2 ; les deux autres : glob 14 uniquement | `@opennextjs/cloudflare` > `glob@13` (GHSA-c6wh et GHSA-qxr8 seulement, GHSA-3g3m y est corrigé par override) ; `@opennextjs/aws` > `@node-minify/core` > `glob@10` ; `testcontainers` > `archiver` > `archiver-utils` > `glob@10` | Build et tests uniquement : parcours de la sortie de build et des fichiers du dépôt, jamais un chemin fourni par un utilisateur.                                                                                                              |
| `minimatch` | [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4), [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)                                                                           | `<11.0.8`         | minimatch 11 uniquement                                                         | `glob@10` (ci-dessus) > `minimatch@9` ; `expo` > `@expo/fingerprint` > `minimatch@10`                                                                                                                                              | Build uniquement, sur des motifs écrits dans le dépôt.                                                                                                                                                                                        |
| `css-what`  | [GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942), [GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4), [GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff) | `<8.1.0`          | css-what 8 uniquement (`css-select@5` exige `^6`)                               | `react-native-svg` > `css-select` > `css-what`                                                                                                                                                                                     | Embarqué dans l'app mais jamais appelé : seuls `SvgCss`, `SvgCssUri` et `SvgWithCss` l'utilisent, et l'app dessine QR codes et graphiques avec des éléments `Svg` simples.                                                                    |

## Corrigés par override

Ces avis ont une version corrigée dans la même majeure et sont fermés par un
override scopé dans `pnpm-workspace.yaml` :

- `uuid@<11.1.1` → `^11.1.1` ([GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq)), via `@expo/config-plugins` > `xcode`. `xcode@3` appelle `require('uuid').v4()`, que uuid 11 expose toujours en CommonJS ; un `expo prebuild --platform ios` passe avec l'override.
- `postcss-selector-parser@<7.1.6` → `^7.1.6` ([GHSA-rj75-hqrm-r3gf](https://github.com/advisories/GHSA-rj75-hqrm-r3gf)), via `nativewind` > `react-native-css-interop` > `tailwindcss@3` et `postcss-nested`. Un `expo export --platform ios` passe avec l'override.
- `terser@<5.51.3` → `^5.51.3` ([GHSA-6jpm-p5cq-9q44](https://github.com/advisories/GHSA-6jpm-p5cq-9q44)), via `@opennextjs/aws` > `@node-minify/terser`, qui fige terser 5.36.0. Le build OpenNext du web et du studio passe avec l'override.
- `glob@>=13.0.0 <13.0.7` → `^13.0.7` ([GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)), via `@opennextjs/cloudflare`. Les deux autres avis `glob` du tableau restent ignorés : ils ne sont corrigés qu'en glob 14.

`node-forge` ([GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv)) est corrigé en 1.4.1 ; le lockfile résout 1.4.4 et l'ignore OSV est retiré.

## Vérifier

```bash
pnpm audit                    # seuls les avis du tableau doivent rester
pnpm why -r glob minimatch css-what braces  # chemins ci-dessus
```
