# AIA II

An agentic coding assistant for Windows that works with **any AI model** — local or cloud. Pick a project folder, describe a task, and AIA II reads, edits and creates files and runs terminal commands for you, asking for approval before it changes anything.

**[ქართული ინსტრუქცია ქვემოთ ↓](#ქართულად)**

![Chat with tool cards and a diff (Georgian UI, light theme)](docs/screenshots/chat-ka-light.png)

![Approval card for a file edit (English UI, dark theme)](docs/screenshots/approval-en-dark.png)

## Features

- **Any model.** Built-in presets for Anthropic Claude, OpenAI, OpenRouter, Google Gemini, Groq, DeepSeek, Mistral, xAI, Ollama and LM Studio, plus any OpenAI-compatible endpoint. Local Ollama and LM Studio servers are detected automatically.
- **Works without native tool calling.** If a model rejects tools, AIA II falls back to a text-based tool protocol automatically.
- **Agent tools.** Read, write and edit files, list folders, glob and grep (respecting `.gitignore`), run commands in PowerShell, cmd or Git Bash, and keep a task list.
- **You stay in control.** File changes (shown as a diff) and commands need your approval. You can deny with a reason, allow a command for the rest of the chat, or switch to auto-accepting edits. File access is confined to the project folder.
- **Keys stay safe.** API keys are encrypted with Windows DPAPI (Electron `safeStorage`) and never reach the UI process. All model requests are made from the main process.
- **Long chats keep working.** When a conversation approaches the model's context window, older messages are summarized automatically (you still see the full history). There is also a manual "Compact context" button; the automatic mode and its threshold are in Settings.
- **Georgian and English UI**, light and dark themes. Chats are saved and restored.

## Requirements

- Windows 10 or 11 (x64)
- [Node.js](https://nodejs.org/) 22 or newer (developed with Node 24) — only needed to build from source
- An API key for a cloud provider, or a local model server such as [Ollama](https://ollama.com/) or [LM Studio](https://lmstudio.ai/)

## Run from source

```powershell
git clone https://github.com/G-Abashidze/aia-ii.git
cd aia-ii
npm install
npm run dev
```

`npm run dev` starts the app with hot reload. To run the production build instead:

```powershell
npm run build
npm start
```

> If `npm install` cannot unpack the Electron binary (this happens when Windows Smart App Control blocks Electron's unzip helper), run `node scripts/install-electron.mjs` once. It downloads Electron and unpacks it with Windows' own `tar.exe`.

## Build the installer

```powershell
npm run dist
```

This creates, under `release\`:

- `AIA-II-Setup-<version>.exe` — the installer
- `AIA-II-<version>-win-x64.zip` — a portable version: unzip anywhere and run `AIA II.exe`

`npm run dist:installer` and `npm run dist:zip` build only one of them.

### Installing

- Run `AIA-II-Setup-<version>.exe`. It installs for the current user without an admin prompt, lets you choose the folder, and adds Start Menu and Desktop shortcuts.
- The installer is not code-signed yet, so Windows SmartScreen may warn: click **More info** → **Run anyway**. On PCs with Smart App Control enabled it may be blocked.
- Uninstall from **Settings → Apps → Installed apps → AIA II**. Your settings and chats in `%APPDATA%\AIA II` are kept; delete that folder to remove them too.
- Silent install: `AIA-II-Setup-<version>.exe /S` (add `/D=C:\path\AIA II` as the last argument to choose the folder).

To sign the build, set `CSC_LINK` (path to a `.pfx`) and `CSC_KEY_PASSWORD` before `npm run dist`, or fill in the commented signing block in `electron-builder.yml`.

## First start

1. Choose the language.
2. Add a provider: pick a preset, paste your API key (not needed for local servers), press **Test connection**, then **Save**. The model list is fetched automatically; you can also add a model name by hand.
3. Choose your project folder.
4. Type a task in the chat. When the assistant wants to change a file or run a command, an approval card appears.

Providers, the default model, language, theme and the shell used for commands can be changed later in **Settings**.

### Using a local model with Ollama

```powershell
ollama pull qwen2.5-coder
```

Make sure Ollama is running, then add the **Ollama** preset in AIA II (default address `http://localhost:11434`). Models with tool-calling support work best.

## Development

| Command | What it does |
| --- | --- |
| `npm run dev` | Run the app with hot reload |
| `npm run build` | Build main, preload and renderer into `out/` |
| `npm run typecheck` | Type-check both the main and the renderer project |
| `npm test` | Unit tests (Vitest) |
| `npm run e2e` | End-to-end scenarios in the real app against a mock model server (run `npm run build` first) |
| `npm run dist` | Build the installer and the portable zip |
| `npm run verify:installer` | Install silently, launch, and uninstall again as a check |

### Project layout

```
src/
  main/        Electron main process
    agent/       agent loop, approvals, system prompt
    providers/   Anthropic, OpenAI-compatible and Ollama adapters
    tools/       file, search, command and todo tools
    store/       settings, encrypted secrets, sessions
  preload/     the narrow, whitelisted IPC bridge
  renderer/    React UI
  shared/      types, IPC contract, i18n (en, ka)
tests/e2e/     Playwright scenarios and the mock model server
scripts/       packaging, icon and Electron install helpers
```

Stack: Electron, TypeScript, React, Vite (electron-vite), Zustand, Zod, Vitest, Playwright.

## Known limitations

- Windows only.
- The end-to-end tests use a mock server that imitates the three wire protocols; behaviour with every real provider has not been verified.
- The installer is unsigned, and there is no auto-update.

## License

No license has been chosen yet. All rights reserved.

---

## ქართულად

**AIA II** არის პროგრამირების AI ასისტენტი Windows-ისთვის, რომელიც **ნებისმიერ მოდელთან** მუშაობს — ლოკალურთან თუ ღრუბლოვანთან. ირჩევთ პროექტის საქაღალდეს, აღწერთ ამოცანას, და AIA II კითხულობს, არედაქტირებს და ქმნის ფაილებს და უშვებს ტერმინალის ბრძანებებს. სანამ რამეს შეცვლის, თქვენს თანხმობას ითხოვს.

### შესაძლებლობები

- **ნებისმიერი მოდელი.** მზა შაბლონები: Anthropic Claude, OpenAI, OpenRouter, Google Gemini, Groq, DeepSeek, Mistral, xAI, Ollama, LM Studio, და ნებისმიერი OpenAI-თავსებადი სერვერი. ლოკალურ Ollama-სა და LM Studio-ს აპი თავად პოულობს.
- **მუშაობს ინსტრუმენტების მხარდაჭერის გარეშეც.** თუ მოდელი ინსტრუმენტებს არ იღებს, აპი ავტომატურად გადადის ტექსტურ რეჟიმზე.
- **ინსტრუმენტები.** ფაილების წაკითხვა, ჩაწერა და რედაქტირება, ძებნა (`.gitignore`-ის გათვალისწინებით), ბრძანებების გაშვება PowerShell-ში, cmd-ში ან Git Bash-ში, ამოცანების სია.
- **კონტროლი თქვენს ხელშია.** ფაილის ცვლილება (diff-ით) და ბრძანება დადასტურებას ითხოვს. შეგიძლიათ უარყოთ მიზეზის მითითებით, ბრძანება ამ ჩატში სამუდამოდ დაუშვათ, ან ცვლილებების ავტომატური მიღება ჩართოთ. აპი პროექტის საქაღალდის გარეთ ფაილებს არ ეხება.
- **გასაღებები დაცულია.** API გასაღებები დაშიფრულია Windows DPAPI-ით და ინტერფეისის პროცესში არასდროს გადადის.
- **გრძელი ჩატებიც მუშაობს.** როცა საუბარი მოდელის კონტექსტის ზღვარს უახლოვდება, ძველი შეტყობინებები ავტომატურად ჯამდება (სრულ ისტორიას მაინც ხედავთ). არის ხელით „კონტექსტის შეკუმშვის" ღილაკიც; ავტომატური რეჟიმი და ზღვარი პარამეტრებშია.
- **ქართული და ინგლისური ინტერფეისი**, ღია და მუქი თემა. ჩატები ინახება.

### რა არის საჭირო

- Windows 10 ან 11 (x64)
- [Node.js](https://nodejs.org/) 22 ან უფრო ახალი — მხოლოდ კოდიდან ასაწყობად
- ღრუბლოვანი პროვაიდერის API გასაღები, ან ლოკალური სერვერი ([Ollama](https://ollama.com/), [LM Studio](https://lmstudio.ai/))

### გაშვება კოდიდან

```powershell
git clone https://github.com/G-Abashidze/aia-ii.git
cd aia-ii
npm install
npm run dev
```

> თუ `npm install` Electron-ს ვერ ხსნის (ეს ხდება, როცა Windows Smart App Control ბლოკავს Electron-ის დამხმარე ფაილს), ერთხელ გაუშვით `node scripts/install-electron.mjs`.

### ინსტალატორის აწყობა

```powershell
npm run dist
```

შედეგი `release\` საქაღალდეში:

- `AIA-II-Setup-<ვერსია>.exe` — ინსტალატორი
- `AIA-II-<ვერსია>-win-x64.zip` — გადასატანი ვერსია: გახსენით ნებისმიერ ადგილას და გაუშვით `AIA II.exe`

### დაყენება

- გაუშვით `AIA-II-Setup-<ვერსია>.exe`. აპი დგება მიმდინარე მომხმარებლისთვის, ადმინისტრატორის უფლების გარეშე; შეგიძლიათ აირჩიოთ საქაღალდე, და იქმნება მალსახმობები Start Menu-სა და Desktop-ზე.
- ინსტალატორი ჯერ ხელმოუწერელია, ამიტომ Windows SmartScreen-მა შეიძლება გაგაფრთხილოთ: დააჭირეთ **More info** → **Run anyway**. ჩართული Smart App Control-ის მქონე კომპიუტერზე შეიძლება დაიბლოკოს.
- წაშლა: **Settings → Apps → Installed apps → AIA II**. პარამეტრები და ჩატები `%APPDATA%\AIA II`-ში რჩება; მათ წასაშლელად წაშალეთ ეს საქაღალდე.

### პირველი გაშვება

1. აირჩიეთ ენა.
2. დაამატეთ პროვაიდერი: აირჩიეთ შაბლონი, ჩასვით API გასაღები (ლოკალურ სერვერს არ სჭირდება), დააჭირეთ **კავშირის შემოწმებას**, შემდეგ **შენახვას**. მოდელების სია ავტომატურად ჩამოიტვირთება; მოდელის სახელის ხელით დამატებაც შეიძლება.
3. აირჩიეთ პროექტის საქაღალდე.
4. ჩაწერეთ ამოცანა ჩატში. როცა ასისტენტს ფაილის შეცვლა ან ბრძანების გაშვება უნდა, დადასტურების ბარათი გამოჩნდება.

პროვაიდერები, ნაგულისხმევი მოდელი, ენა, თემა და ბრძანებების გარსი მოგვიანებით **პარამეტრებში** იცვლება.

### ცნობილი შეზღუდვები

- მხოლოდ Windows.
- სრული ტესტები ცრუ სერვერთან გადის; ყველა ნამდვილ პროვაიდერთან ქცევა შემოწმებული არ არის.
- ინსტალატორი ხელმოუწერელია, ავტომატური განახლება არ არის.
