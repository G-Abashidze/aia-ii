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

## Build a portable app

```powershell
npm run dist
```

This creates:

- `release\AIA II-win-x64\AIA II.exe` — a portable app folder; run the exe directly
- `release\AIA II-win-x64.zip` — the same folder zipped, for copying to another PC

To add Desktop and Start Menu shortcuts, run this from the app folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\create-shortcuts.ps1
```

Add `-Remove` to delete them again.

There is no installer and the app is not code-signed, so Windows SmartScreen or Smart App Control may warn about it or block it on other PCs.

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
| `npm run dist` | Build and package the portable app |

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
- No automatic context compaction yet, so very long chats can exceed a model's context window.
- The end-to-end tests use a mock server that imitates the three wire protocols; behaviour with every real provider has not been verified.
- No installer or auto-update.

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

### მზა აპის აწყობა

```powershell
npm run dist
```

შედეგი:

- `release\AIA II-win-x64\AIA II.exe` — გადასატანი საქაღალდე; exe პირდაპირ ეშვება
- `release\AIA II-win-x64.zip` — იგივე საქაღალდე zip-ად, სხვა კომპიუტერზე გადასატანად

Desktop-ისა და Start Menu-ს მალსახმობებისთვის აპის საქაღალდეში გაუშვით:

```powershell
powershell -ExecutionPolicy Bypass -File .\create-shortcuts.ps1
```

წასაშლელად დაამატეთ `-Remove`.

ინსტალატორი არ არის და აპი ხელმოუწერელია, ამიტომ სხვა კომპიუტერზე Windows SmartScreen-მა ან Smart App Control-მა შეიძლება გაგაფრთხილოთ ან დაბლოკოს.

### პირველი გაშვება

1. აირჩიეთ ენა.
2. დაამატეთ პროვაიდერი: აირჩიეთ შაბლონი, ჩასვით API გასაღები (ლოკალურ სერვერს არ სჭირდება), დააჭირეთ **კავშირის შემოწმებას**, შემდეგ **შენახვას**. მოდელების სია ავტომატურად ჩამოიტვირთება; მოდელის სახელის ხელით დამატებაც შეიძლება.
3. აირჩიეთ პროექტის საქაღალდე.
4. ჩაწერეთ ამოცანა ჩატში. როცა ასისტენტს ფაილის შეცვლა ან ბრძანების გაშვება უნდა, დადასტურების ბარათი გამოჩნდება.

პროვაიდერები, ნაგულისხმევი მოდელი, ენა, თემა და ბრძანებების გარსი მოგვიანებით **პარამეტრებში** იცვლება.

### ცნობილი შეზღუდვები

- მხოლოდ Windows.
- კონტექსტის ავტომატური შეკუმშვა ჯერ არ არის, ამიტომ ძალიან გრძელმა ჩატმა შეიძლება მოდელის კონტექსტს გადააჭარბოს.
- სრული ტესტები ცრუ სერვერთან გადის; ყველა ნამდვილ პროვაიდერთან ქცევა შემოწმებული არ არის.
- ინსტალატორი და ავტომატური განახლება არ არის.
