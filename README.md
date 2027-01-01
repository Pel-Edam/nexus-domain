# Nexus Domain

![CI](https://github.com/Pel-Edam/nexus-domain/actions/workflows/ci.yml/badge.svg)

Shared files, notes and messages over your own network. No internet, no accounts.

## Clone

```bash
git clone <repo-url>
cd nexus-domain
```

## Run

The program lives in `Nexus Domain - Transfer/`.

```bash
cd "Nexus Domain - Transfer"
npm start
```

This needs Node.js 18 or newer. You can also use the copy in `node/` or the launcher files in the folder.

## Test

```bash
cd "Nexus Domain - Transfer"
npm run check
```

`npm run check` runs the syntax check and all tests. `npm test` runs only the tests.

## Publish

- Build an update pack: run `Publish update.cmd` or `Publish update.ps1`.
- Build a Windows program file: run `node build-exe.mjs` (needs Node.js 24 or newer).
- The website files are in `Updates Site/`. Build them with `node dev/build.mjs` there, then deploy with Netlify.

## Files kept out of git

These are local or generated files. They are listed in `.gitignore`.

- `Recovered data */`
- `Nexus Domain - Transfer/Domains/`
- `Nexus Domain - Transfer/Logs/`
- `Nexus Domain - Transfer/certs/`
- `Nexus Domain - Transfer/session.key`
- `Nexus Domain - Transfer/session-registry.json`
- `Nexus Domain - Transfer/guest-links.json`
- `Backups/`
- `Updates/*.zip`
- `Updates Site/dist/downloads`
- `sea-build/`
- `node/`
- `.freebuff/`