#!/usr/bin/env node
/**
 * Čtení Faktur CLI — tenká slupka nad veřejným API `/api/v1`.
 *
 * Záměrně bez jediné závislosti: tenhle soubor je celý balíček. Když bude
 * potřeba sáhnout po něčem z aplikace, znamená to, že to chybí ve veřejném API,
 * a doplnit se to má tam, ne sem.
 *
 * Klíč se bere z `ctenifaktur login`, nebo z `CF_API_KEY`, když má přednost mít
 * prostředí (CI, kontejner). Adresu API mění `CF_API_URL`, výchozí je
 * https://ctenifaktur.cz.
 *
 * `login` v terminálu otevře prohlížeč a klíč si vyzvedne sám; klíč vydaný
 * ručně v aplikaci se pořád vkládá přes `login --key` nebo rourou.
 */

import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir, hostname } from "node:os";

const API_URL = (process.env.CF_API_URL ?? "https://ctenifaktur.cz").replace(/\/+$/, "");

/**
 * Klíč z `login`. Nedrží se v konstantě jako dřív, protože se čte ze souboru, a
 * příkaz `login` musí projít i tehdy, když ještě žádný uložený není.
 */
let apiKey: string | undefined;

/**
 * Zapíná strojově čitelný výstup (`--json`). Drží se v proměnné, protože se
 * přepínač odloupne z argumentů dřív, než se pozná příkaz, a sahá na něj pak
 * každý výpis.
 */
let jsonMode = false;

/**
 * Uložené klíče jdou do konfiguračního adresáře podle XDG, což je i na macOS
 * zvyk, na který uživatelé CLI koukají.
 */
function configPath(): string {
  const base = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(base, "ctenifaktur", "credentials.json");
}

/**
 * Klíče se drží podle adresy API, aby si přihlášení k produkci a k vývojovému
 * serveru nepřepisovala jedno druhé. Kdo se přihlásí na obojí, přepíná mezi
 * nimi pouhým `CF_API_URL` a nemusí se přihlašovat znovu.
 */
type Credentials = Record<string, string>;

async function readCredentials(): Promise<Credentials> {
  const raw = await readFile(configPath(), "utf8").catch(() => "");
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    // Ručně upravený nebo poškozený soubor nesmí shodit každý příkaz. Tváříme
    // se, že přihlášení není, což uživatele pošle na `login`.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

/**
 * Zapisuje se s právy 0600 a adresář s 0700. Bez toho by klíč na sdíleném
 * stroji přečetl kdokoli, a to je heslo do cizího účetnictví.
 */
async function writeCredentials(credentials: Credentials): Promise<void> {
  const path = configPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  // `writeFile` respektuje `mode` jen když soubor zakládá. U existujícího
  // souboru s volnějšími právy by se tiše nic nezměnilo.
  await chmod(path, 0o600);
}

/** Kolik čekat na odpověď API a kolik na dokončení jednoho `PUT`. */
const API_TIMEOUT_MS = 60_000;
const PUT_TIMEOUT_MS = 10 * 60_000;

/**
 * Kolikátý pokus po `429` je poslední. Limit je na klíč a minutu, takže ho
 * vyčerpá druhý běh vedle toho našeho, ne my sami: čekání na dávku se ptá
 * jednou za pět sekund. Vzdát se hned by znamenalo shodit běh nad dávkou,
 * která je už zaplacená a na serveru běží dál.
 */
const RATE_LIMIT_ATTEMPTS = 5;

/**
 * Strop na jedno čekání. Okno limitu je minuta, takže delší čekání by znamenalo
 * jen to, že server poslal nesmyslné `Retry-After`.
 */
const RATE_LIMIT_MAX_WAIT_MS = 90_000;

/**
 * Klíč jde v hlavičce `Authorization`, takže `http://` by ho poslalo v čitelné
 * podobě komukoli na trase. Povolujeme ho jen na localhostu, kde se s CLI dělá
 * vývoj a kde po drátě nic neteče.
 */
function assertSecureApiUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail(`CF_API_URL není platná adresa: ${url}`, "cli_usage");
  }
  if (parsed.protocol === "https:") return;
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol === "http:" && local) return;
  fail(`CF_API_URL musí být https (mimo localhost), je ${parsed.protocol}//${parsed.host}`, "cli_usage");
}

/**
 * `fetch` s časovým limitem. Bez něj zaseknuté spojení drží CLI navždy: strop
 * 30 minut v `pollUntilDone` se počítá mezi dotazy, takže se během visícího
 * požadavku nikdy nevyhodnotí.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Jestli už dokument na stdout odešel. Hlídá slib „právě jeden dokument". */
let printed = false;

/**
 * Jediný zápis na stdout v režimu `--json`. Za běh nejvýš jeden: dva objekty za
 * sebou dávají něco, co `jq` ani `JSON.parse` nepřečte.
 */
function printJson(value: unknown): void {
  const document = `${JSON.stringify(value)}\n`;
  // Nastavuje se před zápisem, ne po něm: když se zápis v půlce rozbije, je
  // na stdout kus dokumentu a druhý pokus by se k němu jen přilepil.
  printed = true;
  writeAll(1, document);
}

/** Uspává o pár milisekund, aniž by k tomu potřeboval `await`. */
const IDLE = new Int32Array(new SharedArrayBuffer(4));

/**
 * Zápis, který přežije `process.exit`.
 *
 * Zápis do roury je v Node asynchronní a `process.exit` ho nepočká, takže
 * poslední řádky skončí nedopsané. U dokumentu je to vidět hned — delší než
 * rourová vyrovnávací paměť (64 KiB) přijde useknutý uprostřed a takový JSON
 * není kratší odpověď, je to neplatný dokument k návratovému kódu 1, tedy
 * k nerozeznání od pádu nástroje. Odmítnutý export pěti set dokladů se k tomu
 * stropu dostane na doraz: `mixed_accounting_units` vrací řádek na každý
 * doklad. Na chybovém výstupu je v sázce rada, čím si pro dávku dojít.
 */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (let written = 0; written < bytes.length; ) {
    try {
      written += writeSync(fd, bytes, written);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Čtenář zavřel rouru (`| head -1`). Není komu dopisovat a spadnout na
      // tom by z běžného ukončení udělalo chybu; `console.log` mlčí taky.
      if (code === "EPIPE") return;
      if (code !== "EAGAIN") throw error;
      // Roura je plná a nikdo z ní právě nečte. Není to chyba zápisu, jen
      // „teď ne", takže se počká a zkusí znovu. Bez toho čekání by z opakování
      // bylo vytížené jádro po celou dobu, co si čtenář dává načas.
      Atomics.wait(IDLE, 0, 0, 5);
    }
  }
}

/**
 * Věta pro člověka, která se v `--json` neztrácí, jen mění proud: standardní
 * výstup tam patří tomu jedinému dokumentu, takže všechno ostatní jde na
 * chybový. Bez přepínače zůstává přesně tam, kde byla.
 */
function note(line: string): void {
  // Synchronně, ať je na chybovém výstupu jediný pisatel a řádky se nemůžou
  // předběhnout: `writeAll` v `failFromApi` by jinak proskočil před tenhle
  // řádek a `process.exit` by ho zahodil — a je to on, kdo nese id dávky.
  if (jsonMode) writeAll(2, `${line}\n`);
  else console.log(line);
}

/**
 * Kódy chyb, které vzniknou tady v CLI, ne na serveru.
 *
 * Vlastní jmenný prostor s předponou `cli_`: kódy z API jsou publikovaný
 * kontrakt v OpenAPI a přimíchat si mezi ně vlastní hodnotu by znamenalo, že
 * volající větví podle kódu, který mu server nikdy nepošle. Vidí je jen
 * `--json`; do textového výpisu se nevypisují, aby se hlášky nezměnily.
 */
type CliErrorCode =
  | "cli_usage"
  | "cli_not_logged_in"
  | "cli_file_not_found"
  | "cli_upload_failed"
  | "cli_timeout"
  | "cli_network"
  | "cli_unexpected";

/** Neúspěch = nenulový exit kód, jinak by se chyba ve skriptu ztratila. */
function fail(message: string, code: CliErrorCode): never {
  // `printed` je pojistka pro chybu, která přijde až po vypsaném dokumentu:
  // druhý by se k němu přilepil a rozbil i ten první, takže zbývá věta na
  // chybový výstup a návratový kód.
  if (jsonMode && !printed) printJson({ error: { code, message } });
  else writeAll(2, `Chyba: ${message}\n`);
  process.exit(1);
}

interface ApiError {
  error?: { code?: string; message?: string; details?: unknown };
}

/**
 * Chyba tak, jak ji hlásí veřejné API. Kód je stabilní kontrakt, na který se dá
 * navěsit větvení; věta je pro člověka a měnit se může.
 */
interface Failure {
  code: string;
  message: string;
  details?: unknown;
}

/** Rozebere chybovou odpověď na kód, větu a detaily. */
async function describeFailure(response: Response): Promise<Failure> {
  const body = (await response.json().catch(() => ({}))) as ApiError;

  // Náš 429 kód v těle nese, ale 429 od brány před aplikací ne. Bez tohohle by
  // jediná chyba, u které dokumentace slibuje strojově čitelný kód před
  // dvojtečkou, byla zrovna ta, kde ho volající nenajde.
  if (response.status === 429 && !body.error?.code) {
    const retry = response.headers.get("retry-after");
    return {
      code: "rate_limited",
      message: `překročen limit požadavků${retry ? `, zkuste to za ${retry} s` : ""}`,
    };
  }

  return {
    code: body.error?.code ?? `http_${response.status}`,
    message: body.error?.message ?? response.statusText,
    // `JSON.stringify` klíč s `undefined` vynechá, takže se chybějící detaily
    // v dokumentu neobjeví jako `"details": null`. To je jiné tvrzení: „server
    // poslal prázdno" místo „server neposlal nic".
    details: body.error?.details,
  };
}

/**
 * Konec běhu chybou, kterou ohlásil server.
 *
 * V `--json` se propouští celá obálka `{ "error": … }` tak, jak přišla z API,
 * včetně `details`: je to tentýž tvar, který by volající dostal, kdyby na
 * endpoint sáhl sám, takže na něj sedne stejné větvení.
 *
 * @param hint Věta navíc pro člověka. I v `--json` jde na chybový výstup, ne do
 *   dokumentu: obálka chyby má zůstat tím, co poslalo API.
 */
function failFromApi(error: Failure, hint?: string): never {
  if (jsonMode && !printed) printJson({ error });
  else writeAll(2, `Chyba: ${error.code}: ${error.message}${formatDetails(error.details)}\n`);
  // Taky synchronně: tahle věta říká, čím si dojít pro zaplacenou dávku, a
  // `process.exit` hned za ní by ji do plné roury nedopsal.
  if (hint) writeAll(2, `${hint}\n`);
  process.exit(1);
}

/**
 * Detaily z chybové odpovědi jako řádky pod hlášku.
 *
 * Dokumentace na ně u odmítnutí přímo posílá: smíšenou dávku má volající
 * rozdělit podle `details.documents[]`, export výpisů podle
 * `details.statements[]`. Zahodit je tedy znamená, že tu radu přes CLI nejde
 * uposlechnout, i když ji server poslal.
 */
function formatDetails(details: unknown): string {
  if (details === null || details === undefined) return "";

  const lines = Array.isArray(details)
    ? details.map((item) => `  - ${describeDetail(item)}`)
    : typeof details === "object"
      ? Object.entries(details as Record<string, unknown>).flatMap(([key, value]) =>
          Array.isArray(value)
            ? [`  ${key}:`, ...value.map((item) => `    - ${describeDetail(item)}`)]
            : [`  ${key}: ${describeDetail(value)}`],
        )
      : [`  ${describeDetail(details)}`];

  return lines.length > 0 ? `\n${lines.join("\n")}` : "";
}

/**
 * Jeden údaj na řádek. Objekt se rozepíše na `klíč=hodnota`, ne jako JSON: tyhle
 * řádky se čtou okem a grepují ve skriptu, a `id=… ico=…` je na obojí lepší než
 * uvozovky a složené závorky.
 */
function describeDetail(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) return value.map(describeDetail).join(", ");
  return Object.entries(value as Record<string, unknown>)
    .map(([key, inner]) => `${key}=${inner === null || typeof inner !== "object" ? String(inner) : JSON.stringify(inner)}`)
    .join(" ");
}

/**
 * Jak dlouho čekat po `429`. Přednost má `Retry-After` od serveru, ten ví, kdy
 * se okno limitu překlopí; bez něj se čeká exponenciálně. Vteřina dole drží
 * `Retry-After: 0` od toho, aby se z opakování stala smyčka bez čekání.
 */
function retryAfterMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  const clamp = (ms: number) => Math.min(Math.max(ms, 1000), RATE_LIMIT_MAX_WAIT_MS);
  if (!header) return clamp(2 ** attempt * 1000);

  const seconds = Number(header);
  if (Number.isFinite(seconds)) return clamp(seconds * 1000);

  // RFC dovoluje i datum. Přijde od brány, naše API posílá vteřiny.
  const at = Date.parse(header);
  if (Number.isFinite(at)) return clamp(at - Date.now());

  return clamp(2 ** attempt * 1000);
}

/**
 * Jedno volání API: autorizace, kontrola chyby, syrová odpověď. Export si ji
 * bere takhle, protože nevrací JSON, ale bajty souboru.
 *
 * `429` se přečká a volání zopakuje. Limit je dočasný stav, ne chyba požadavku,
 * a opakovat je bezpečné: čtení jsou idempotentní ze své podstaty a zakládání
 * dávky drží `Idempotency-Key`, který se mezi pokusy nemění.
 *
 * @param hint Věta navíc, když ani opakování nepomůže. Slouží k tomu, aby po
 *   vyčerpaném limitu uprostřed čekání na dávku uživatel věděl, že zaplacená
 *   dávka běží dál, a čím si pro výsledek dojít.
 */
async function apiRequest(
  path: string,
  init: RequestInit = {},
  hint?: string,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetchWithTimeout(
      `${API_URL}/api/v1${path}`,
      {
        ...init,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
      },
      API_TIMEOUT_MS,
    );

    if (response.ok) return response;

    if (response.status === 429 && attempt < RATE_LIMIT_ATTEMPTS) {
      const wait = retryAfterMs(response, attempt);
      // Na chybový výstup, aby na stdout zůstaly jen řádky s id.
      console.error(
        `Limit požadavků vyčerpán, čekám ${Math.ceil(wait / 1000)} s (pokus ${attempt} z ${RATE_LIMIT_ATTEMPTS - 1}).`,
      );
      await sleep(wait);
      continue;
    }

    failFromApi(await describeFailure(response), hint);
  }
}

async function api<T>(path: string, init: RequestInit = {}, hint?: string): Promise<T> {
  const response = await apiRequest(path, init, hint);
  return response.json() as Promise<T>;
}

interface AccountingUnit {
  id: string;
  name: string;
  ico: string;
  dic: string | null;
  vatPayer: string;
  accountingSystem: string | null;
}

/**
 * Načte klíč z terminálu, aniž by ho vypsal. Výzva jde na chybový výstup, aby
 * `login` fungoval i s přesměrovaným stdoutem.
 */
function readSecretFromTty(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const { stdin, stderr } = process;
    stderr.write(prompt);
    let value = "";

    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 0x0d || byte === 0x0a) {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          stderr.write("\n");
          return resolve(value);
        }
        // Ctrl-C v raw režimu nedojde k výchozímu obslužníku, přerušení se
        // musí udělat ručně, jinak by šlo z výzvy odejít jen zabitím procesu.
        if (byte === 0x03) {
          stdin.setRawMode(false);
          stderr.write("\n");
          process.exit(130);
        }
        if (byte === 0x7f || byte === 0x08) {
          value = value.slice(0, -1);
          continue;
        }
        value += String.fromCharCode(byte);
      }
    };

    stdin.resume();
    stdin.setRawMode(true);
    stdin.on("data", onData);
  });
}

/** Klíč z roury, aby šlo `echo "$KLIC" | ctenifaktur login` ze skriptu. */
async function readSecretFromPipe(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

/**
 * Přihlášení přes prohlížeč, jak ho zná `gh auth login` a spol.
 *
 * Nahrazuje ruční kolečko „vydej klíč v aplikaci, zkopíruj, vlož sem". CLI si
 * řekne o kód, ukáže ho a otevře prohlížeč; člověk tam kód porovná, vybere
 * kancelář a oprávnění, a klíč vznikne až v tu chvíli. Do terminálu se tedy
 * nikdy nevkládá nic z toho, co by se dalo přečíst přes rameno nebo vylovit
 * z historie shellu.
 *
 * Ruční cesta zůstává: `login --key`, roura a `CF_API_KEY`. Prohlížeč není
 * všude, a klíč pro CI vydává člověk v aplikaci tak jako dřív.
 */

/** Co terminál o sobě řekne. Jde do jména klíče a na schvalovací obrazovku. */
async function clientLabel(): Promise<string> {
  const machine = hostname().replace(/\.local$/, "");
  const version = await packageVersion().catch(() => "");
  return `CLI${version ? ` ${version}` : ""} na ${machine || "neznámém stroji"}`;
}

interface DeviceStart {
  userCode: string;
  deviceCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

interface DevicePoll {
  status: "pending" | "slow_down" | "approved" | "denied" | "expired";
  apiKey?: string;
  keyName?: string;
  workspace?: { id: string; name: string };
  scopes?: string[];
}

/**
 * Volání bez klíče, protože klíč je zrovna to, o co jde.
 *
 * Vlastní cesta místo `api()`: ta posílá `Authorization` vždycky, a `Bearer
 * undefined` by tyhle dva endpointy odmítly dřív, než by se k čemukoli dostaly.
 * Opakování po `429` tu taky nedává smysl, limit na zahájení je na adresu a
 * čekat na něj minutu je horší odpověď než to říct rovnou.
 */
async function apiAnonymous<T>(path: string, body: unknown): Promise<T> {
  const response = await fetchWithTimeout(
    `${API_URL}/api/v1${path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    API_TIMEOUT_MS,
  );
  if (!response.ok) failFromApi(await describeFailure(response));
  return response.json() as Promise<T>;
}

/**
 * Rámeček kolem kódu.
 *
 * Kód se porovnává očima proti tomu, co ukazuje prohlížeč, takže má být to
 * jediné, co v terminálu vyčnívá. Počítá se v kódových bodech, ne v bajtech:
 * `Ověřovací` má diakritiku a `length` na bufferu by rámeček rozhodil.
 */
function boxed(lines: string[]): string {
  const width = Math.max(...lines.map((line) => [...line].length));
  const rule = "\u2500".repeat(width + 2);
  const body = lines.map((line) => {
    const pad = width - [...line].length;
    const left = Math.floor(pad / 2);
    return `\u2502 ${" ".repeat(left)}${line}${" ".repeat(pad - left)} \u2502`;
  });
  return [`\u250c${rule}\u2510`, ...body, `\u2514${rule}\u2518`]
    .map((line) => `  ${line}`)
    .join("\n");
}

const SPINNER_FRAMES = ["\u280b", "\u2819", "\u2839", "\u2838", "\u283c", "\u2834", "\u2826", "\u2827", "\u2807", "\u280f"];

/**
 * Otáčející se znak po dobu čekání, a jen tam, kde má smysl.
 *
 * Mimo terminál se z něj stane jeden řádek: v přesměrovaném výstupu, v logu CI
 * a v `--json` by se z překreslování stalo smetí, které nikdo nečte. Kurzor se
 * skrývá a vrací, včetně cesty přes Ctrl-C, protože terminál, kterému po
 * přerušení zmizí kurzor, vypadá rozbitě ještě dlouho po nás.
 */
function startSpinner(label: string): () => void {
  if (jsonMode || !process.stderr.isTTY) {
    note(label);
    return () => {};
  }

  let frame = 0;
  const restore = () => process.stderr.write("\r\u001b[2K\u001b[?25h");
  process.stderr.write("\u001b[?25l");
  const timer = setInterval(() => {
    process.stderr.write(`\r  ${SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length]} ${label}`);
  }, 90);
  // Bez `unref` by tenhle časovač držel proces naživu i po dokončení běhu.
  timer.unref();
  process.once("exit", restore);

  return () => {
    clearInterval(timer);
    process.off("exit", restore);
    restore();
  };
}

/**
 * Otevře prohlížeč, a když se to nepovede, nic tím nezkazí: adresa je vypsaná
 * o řádek výš a je to jediné, na čem přihlášení opravdu stojí. Chyba se proto
 * polyká, ne hlásí; `spawn` selže na hlavě bez GUI, v kontejneru i přes SSH,
 * a v žádném z těch případů to není chyba běhu.
 */
function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? // Prázdný řetězec je titulek okna. Bez něj by `start` vzal za titulek
          // adresu a neotevřel nic.
          ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command as string, args as string[], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Viz výš.
  }
}

/**
 * Čeká na rozhodnutí v prohlížeči.
 *
 * Vlastní strop podle `expiresIn` ze serveru, ne nekonečná smyčka: kdo okno
 * zavře, aniž by cokoli zvolil, nesmí nechat terminál viset navždy.
 */
async function pollForKey(start: DeviceStart): Promise<DevicePoll> {
  const deadline = Date.now() + start.expiresIn * 1000;
  let wait = Math.max(1, start.interval) * 1000;

  // Ptát se hned a čekat až mezi dotazy, ne naopak. Kdo potvrdí rychle, čeká
  // jinak celý interval v terminálu, ve kterém se už nic nestane, a to je
  // přesně ta část toku, kterou má tenhle příkaz zrychlit.
  for (let first = true; Date.now() < deadline; first = false) {
    if (!first) await sleep(wait);
    const poll = await apiAnonymous<DevicePoll>("/auth/device/token", {
      deviceCode: start.deviceCode,
    });

    if (poll.status === "approved") return poll;
    if (poll.status === "denied") {
      fail("přihlášení jste v prohlížeči nepovolili", "cli_usage");
    }
    if (poll.status === "expired") {
      fail("platnost kódu vypršela, spusťte ctenifaktur login znovu", "cli_usage");
    }
    // Server říká, že se ptáme rychleji, než dovolil. Přidat vteřinu a jet dál
    // je jediná správná odpověď; hlásit to uživateli není co.
    if (poll.status === "slow_down") wait += 1000;
  }

  fail("v daném čase nikdo přihlášení nepotvrdil", "cli_timeout");
}

/** Přihlášení přes prohlížeč. Vrací klíč, který si vyzvedlo. */
async function loginViaBrowser(noBrowser: boolean): Promise<DevicePoll> {
  const start = await apiAnonymous<DeviceStart>("/auth/device", {
    clientLabel: await clientLabel(),
  });

  note("");
  note(boxed(["Ověřovací kód", "", [...start.userCode].join(" ")]));
  note("");

  if (noBrowser) {
    note(`Otevřete v prohlížeči: ${start.verificationUriComplete}`);
  } else {
    openBrowser(start.verificationUriComplete);
    note("Otevíráme prohlížeč, potvrďte tam, že kód souhlasí.");
    note(`Kdyby se neotevřel: ${start.verificationUriComplete}`);
  }
  note("");

  const stop = startSpinner("Čekáme na potvrzení, přerušíte Ctrl-C");
  try {
    return await pollForKey(start);
  } finally {
    stop();
  }
}

/**
 * Ruční klíč se schválně nedá předat hodnotou přepínače. Skončil by v historii
 * shellu a v seznamu procesů, což je přesně to, čemu se `login` vyhýbá; pro
 * automatizaci je tu `CF_API_KEY` a roura. `--key` proto jen přepne na výzvu,
 * hodnotu za sebou nemá.
 */
async function cmdLogin(pasteKey: boolean, noBrowser: boolean): Promise<void> {
  // Kód má komu ukázat jen terminál, takže bez něj (roura, CI) platí původní
  // cesta beze změny. `--no-browser` je výjimka schválně: znamená „udělej to
  // přes prohlížeč, jen ho neotevírej", což je celý ten tok, ne jeho detail,
  // a je to jediné, čím si ho vyžádá obal, který CLI spouští bez terminálu.
  if (!pasteKey && (noBrowser || process.stdin.isTTY)) {
    const approved = await loginViaBrowser(noBrowser);
    return finishLogin(approved.apiKey ?? "", approved);
  }

  const key = process.stdin.isTTY
    ? await readSecretFromTty(`Klíč pro ${API_URL} (nevypisuje se): `)
    : await readSecretFromPipe();

  if (!key) fail("klíč je prázdný", "cli_usage");
  if (!key.startsWith("cf_")) {
    // Typicky se sem vloží něco jiného, třeba id jednotky. Ověření níž by to
    // odhalilo taky, ale až chybou ze serveru, která to neřekne tak jasně.
    fail("tohle nevypadá jako API klíč, ten začíná na cf_", "cli_usage");
  }

  return finishLogin(key);
}

/**
 * Konec obou cest: ověřit, uložit, ohlásit.
 *
 * Ověřuje se i klíč z prohlížeče, i když ho server právě vydal. Není to
 * nedůvěra: uložený nefunkční klíč je horší než žádný, protože se chyba objeví
 * až u prvního nahrávání.
 *
 * Ověřuje se přes `/credits`, ne přes `/accounting-units`. Na schvalovací
 * obrazovce jde odškrtnout obě čtecí oprávnění a povolit klíč jen na nahrávání;
 * takový klíč je platný, ale `/accounting-units` ho odmítne s
 * `insufficient_scope` a `login` by skončil chybou, přestože v prohlížeči vše
 * proběhlo. `/credits` je jediné, na co dosáhne každý rozsah. Počet jednotek se
 * zjišťuje až potom a jeho selhání přihlášení neshodí: je to věta navíc, ne
 * podmínka.
 *
 * @param approved Odpověď, když klíč přišel z prohlížeče. Nese jméno kanceláře,
 *   které se z klíče samotného nedá zjistit.
 */
/**
 * Kolik účetních jednotek klíč vidí, nebo `null`, když na ně nemá oprávnění.
 *
 * Vlastní `fetch` místo `api()`, protože `api()` na neúspěch zavolá
 * `failFromApi` a ukončí proces, což je tady špatná odpověď: klíč je v pořádku,
 * jen na tenhle jeden endpoint nedosáhne.
 */
async function countAccountingUnits(): Promise<number | null> {
  const response = await fetchWithTimeout(
    `${API_URL}/api/v1/accounting-units`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
    API_TIMEOUT_MS,
  );
  if (!response.ok) return null;
  const { accountingUnits } = (await response.json()) as { accountingUnits: AccountingUnit[] };
  return accountingUnits.length;
}

async function finishLogin(key: string, approved?: DevicePoll): Promise<void> {
  if (!key) fail("server nevrátil klíč", "cli_unexpected");

  // Ověřit dřív, než se uloží.
  apiKey = key;
  await api<unknown>("/credits");

  // `null` znamená „klíč na to nemá oprávnění", ne nula. Nula je legitimní
  // odpověď a člověk, který ji uvidí, má jít založit účetní jednotku; klíč jen
  // na nahrávání takovou radu nepotřebuje.
  const accountingUnitCount = await countAccountingUnits();

  const credentials = await readCredentials();
  credentials[API_URL] = key;
  await writeCredentials(credentials);

  // `login` nemá odpověď API, kterou by šlo propustit, takže dokument nese to
  // jediné, co příkaz udělal. Cesta k souboru s klíčem v něm schválně není: do
  // strojového výstupu, který končí v logu CI, nepatří ani nápověda, kde klíč
  // hledat. A `accountingUnitCount`, ne `accountingUnits`: to jméno má v API
  // pole objektů a číslo pod ním by z jednoho klíče udělalo dvě různé věci.
  if (jsonMode) {
    return printJson({
      apiUrl: API_URL,
      loggedIn: true,
      ...(accountingUnitCount === null ? {} : { accountingUnitCount }),
      // Jen u přihlášení přes prohlížeč: u vloženého klíče nemáme kancelář
      // odkud vzít a `"workspace": null` by tvrdilo, že žádnou nemá.
      ...(approved?.workspace ? { workspace: approved.workspace } : {}),
    });
  }

  if (approved?.workspace?.name) {
    console.log(`Přihlášeno ke kanceláři ${approved.workspace.name}.`);
  } else {
    console.log(`Přihlášeno k ${API_URL}.`);
  }
  console.log(`Klíč uložen do ${configPath()}.`);
  if (approved?.keyName) {
    console.log(`V aplikaci ho najdete jako „${approved.keyName}" v sekci Tým a nastavení, část API klíče, a tamtéž ho zneplatníte.`);
  }
  if (accountingUnitCount === null) {
    console.log("Klíč má jen oprávnění k nahrávání, takže účetní jednotky nevypíše.");
  } else {
    console.log(`Účetní jednotky vypíše ctenifaktur units, klíč jich teď vidí ${accountingUnitCount}.`);
  }
}

async function cmdLogout(): Promise<void> {
  const credentials = await readCredentials();
  const wasLoggedIn = API_URL in credentials;

  if (wasLoggedIn) {
    delete credentials[API_URL];
    if (Object.keys(credentials).length === 0) {
      await rm(configPath(), { force: true });
    } else {
      await writeCredentials(credentials);
    }
  }

  // Jeden dokument na obě větve: po odhlášení i bez přihlášení platí pro
  // volajícího totéž. Rozdíl „nebyl jsi přihlášen" je věta pro člověka.
  if (jsonMode) return printJson({ apiUrl: API_URL, loggedIn: false });
  console.log(
    wasLoggedIn
      ? `Odhlášeno od ${API_URL}. Klíč zneplatníte v aplikaci.`
      : `K ${API_URL} nejste přihlášeni.`,
  );
}

interface Credits {
  remaining: number;
  planRemaining: number;
  credits: number;
  plan: string;
  periodEnd: string;
}

/**
 * Čeština chce tvar podle počtu. Zvlášť od `filesLabel`, protože tady jde
 * o doklady, ne o soubory, a z jednoho souboru jich vzniká víc.
 */
function documentsLabel(count: number): string {
  if (count === 1) return "1 doklad";
  if (count > 1 && count < 5) return `${count} doklady`;
  return `${count} dokladů`;
}

/**
 * Kolik toho kancelář ještě zpracuje.
 *
 * Rozpad na tarif a kredity není kosmetika: tarifní část se k datu obnoví,
 * kreditová ne. Kdo plánuje velkou dávku na začátku měsíce, počítá s něčím
 * jiným než ten, kdo ji posílá poslední den období.
 */
async function cmdCredits(): Promise<void> {
  const state = await api<Credits>("/credits");

  if (!jsonMode) {
    const renews = new Date(state.periodEnd).toLocaleDateString("cs-CZ");
    console.log(`Zbývá ${documentsLabel(state.remaining)}.`);
    console.log(`Z toho tarif ${state.plan}: ${state.planRemaining} (obnoví se ${renews}), kredity: ${state.credits}.`);
  }

  // U výpisů a dokladů nad 10 stran je to odhad: cena se počítá podle stran a ty
  // zjistí server až při zpracování. Bez téhle věty by pětistránkový výpis
  // vypadal jako jeden doklad. Platí to i pro dokument — z čísel v něm se to
  // odvodit nedá — takže v `--json` ta věta nemizí, jen jde na chybový výstup.
  note("U bankovních výpisů a dokladů nad 10 stran je to odhad, jejich cena se počítá podle stran.");

  if (jsonMode) printJson(state);
}

async function cmdUnits(): Promise<void> {
  const response = await api<{ accountingUnits: AccountingUnit[] }>("/accounting-units");
  // Celá obálka, ne jen pole: `--json` má vracet to, co vrátilo API, a to je
  // `{ "accountingUnits": … }`. Rozbalit ji tady by znamenalo, že volající
  // dostane z CLI jiný tvar než z endpointu, na který se dívá v OpenAPI.
  if (jsonMode) return printJson(response);

  const { accountingUnits } = response;
  if (accountingUnits.length === 0) {
    console.log("Žádné účetní jednotky.");
    return;
  }

  for (const unit of accountingUnits) {
    const system = unit.accountingSystem ? `, ${unit.accountingSystem}` : "";
    console.log(`${unit.id}  ${unit.name} (IČO ${unit.ico}${system})`);
  }
}

interface DocumentListItem {
  id: string;
  fileName: string;
  status: "completed" | "failed";
  archived: boolean;
  accountingUnitId: string | null;
  createdAt: string;
}

interface DocumentListResponse {
  documents: DocumentListItem[];
  total: number;
  page: number;
  limit: number;
}

async function cmdDocuments(
  unit?: string,
  page?: string,
  limit?: string,
): Promise<void> {
  const query = new URLSearchParams();
  if (unit) query.set("accountingUnitId", unit);
  if (page) query.set("page", page);
  if (limit) query.set("limit", limit);

  const suffix = query.size > 0 ? `?${query}` : "";
  const response = await api<DocumentListResponse>(`/documents${suffix}`);
  if (jsonMode) return printJson(response);

  if (response.documents.length === 0) {
    console.log(
      response.total === 0
        ? "Žádné doklady."
        : `Na stránce ${response.page} nejsou žádné doklady.`,
    );
  }

  for (const document of response.documents) {
    const date = new Date(document.createdAt).toLocaleDateString("cs-CZ");
    const state = document.status === "failed" ? "selhalo" : "hotovo";
    const unitLabel = document.accountingUnitId
      ? `jednotka ${document.accountingUnitId}`
      : "nezařazeno";
    const columns = [document.id, date, state];
    if (document.archived) columns.push("archiv");
    columns.push(document.fileName, unitLabel);
    console.log(columns.join("  "));
  }

  if (response.total > 0) {
    const pages = Math.ceil(response.total / response.limit);
    console.log(`Strana ${response.page} z ${pages}, celkem ${response.total}.`);
  }
}

interface CreateUploadResponse {
  batchId: string;
  uploads: Array<{ uploadId: string; fileName: string; uploadUrl: string; expiresAt: string }>;
}

interface BatchStatus {
  id: string;
  /**
   * Který endpoint dávku založil, a tím i ke kterému zdroji patří
   * `uploads[].documentIds`. Volitelné, protože starší server ho neposílá.
   */
  kind?: "documents" | "bank-statements";
  status: "pending" | "processing" | "completed" | "completed_with_failures" | "failed";
  counts: Record<string, number>;
  uploads: Array<{
    uploadId: string;
    fileName: string;
    status: string;
    documentIds: string[];
    /** Přítomné, jen když z nahrání vzniklo méně, než soubor obsahoval. */
    incomplete?: { discarded: number; unparsed: number };
    errorCode?: string;
  }>;
}

const TERMINAL = new Set(["completed", "completed_with_failures", "failed"]);

/** Stavy jednoho nahrání, u kterých se ještě čeká na výsledek. */
const RUNNING = new Set(["pending", "processing"]);

/** Kolikrát zkusit `PUT` do úložiště, než soubor prohlásíme za nenahraný. */
const PUT_ATTEMPTS = 3;

/**
 * Kolik souborů posílat najednou. Dávka může mít až 300 souborů po 25 MB a
 * každý se před odesláním načte celý do paměti, takže bez tohohle stropu by
 * špička byla jednotky gigabajtů a stovky souběžných spojení. Se čtyřmi
 * pracovníky je špička daná velikostí souborů, ne velikostí dávky.
 */
const PUT_CONCURRENCY = 4;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Čeština chce tvar podle počtu, jinak CLI hlásí „1 souborů". Nula sem nedojde:
 * `cmdUpload` na ní končí přes `fail` ještě před výpisem.
 */
function filesLabel(count: number): string {
  if (count === 1) return "1 soubor";
  if (count < 5) return `${count} soubory`;
  return `${count} souborů`;
}

/**
 * Přípona → MIME. Typ se deklaruje podle přípony a nehádá se z obsahu, aby
 * soubor dorazil pod tím, čím se jmenuje.
 */
const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  // Tentýž JPEG pod názvy, které dává Windows a Outlook nebo starší programy.
  jfif: "image/jpeg",
  jpe: "image/jpeg",
  jif: "image/jpeg",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  tiff: "image/tiff",
  tif: "image/tiff",
  isdoc: "application/xml",
  xml: "application/xml",
  // Jen pro výpisy: CSV report z platební brány. Na `/documents` ho server
  // odmítne s `unsupported_file_type`, což je správná odpověď — fakturou CSV
  // report není.
  csv: "text/csv",
  // Jen pro výpisy: soubor BEST z Komerční banky. Vlastní MIME nemá, server ho
  // pozná podle přípony a mezi doklady ho odmítne.
  okm: "application/octet-stream",
  kmo: "application/octet-stream",
};

/**
 * Soubor bez přípony hlásíme jako PDF, protože to je typický případ (doklad
 * stažený z internetového bankovnictví). Neznámá přípona jde stejnou cestou a
 * server ji odmítne s `unsupported_file_type`, což je srozumitelnější než
 * hádání typu tady.
 */
function contentTypeFor(fileName: string): string {
  const lower = fileName.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return "application/pdf";
  return CONTENT_TYPES[lower.slice(dot + 1)] ?? "application/pdf";
}

/**
 * Pošle jeden soubor na předpodepsanou adresu. Vrací, jestli se to povedlo.
 *
 * Opakování je na nás, protože veřejné API nemá kam selhání nahlásit. Adresa
 * platí 15 minut, takže na pár pokusů je prostor, a úspěšný druhý pokus je pro
 * server nerozeznatelný od pomalého prvního.
 */
async function putFile(
  uploadUrl: string,
  source: { path: string; fileName: string },
): Promise<boolean> {
  const bytes = await readFile(source.path);

  for (let attempt = 1; attempt <= PUT_ATTEMPTS; attempt++) {
    try {
      const put = await fetchWithTimeout(
        uploadUrl,
        { method: "PUT", body: bytes },
        PUT_TIMEOUT_MS,
      );
      if (put.ok) return true;
      // 4xx od úložiště je odmítnutí, ne výpadek; opakování ho nespraví.
      if (put.status < 500) {
        console.error(`Nahrání selhalo: ${source.fileName} (HTTP ${put.status})`);
        return false;
      }
    } catch {
      // Síťová chyba, zkusíme znovu.
    }
    if (attempt === PUT_ATTEMPTS) {
      console.error(`Nahrání selhalo: ${source.fileName} (pokusů: ${PUT_ATTEMPTS})`);
    } else {
      await sleep(attempt * 1000);
    }
  }
  return false;
}

/** Druh dokumentu, který se nahrává. Určuje endpoint, nic se nehádá z obsahu. */
type UploadKind = "document" | "statement";

const UPLOAD_ENDPOINT: Record<UploadKind, string> = {
  document: "/documents",
  statement: "/bank-statements",
};

/**
 * Nahraje soubory a počká na dokončení.
 *
 * Dva kroky veřejného API (POST → PUT) schováváme schválně: z pohledu uživatele
 * je nahrání jedna operace. Presigned PUT je bez hlaviček, takže se posílají
 * holé bajty.
 *
 * `kind` je vlastní příkaz, ne přepínač: kdyby se druh dokumentu zadával
 * volitelným `--statement`, znamenalo by zapomenout ho stejně jako dnes
 * „tohle je faktura", a výpis vytěžený jako faktura projde, zaplatí se a
 * exportuje se jako faktura od banky s nulovými částkami.
 */
async function cmdUpload(
  files: string[],
  kind: UploadKind,
  unitId?: string,
  idempotencyKey?: string,
): Promise<void> {
  if (files.length === 0) fail("zadejte alespoň jeden soubor", "cli_usage");

  const descriptors = await Promise.all(
    files.map(async (path) => {
      const info = await stat(path).catch(() => fail(`soubor neexistuje: ${path}`, "cli_file_not_found"));
      // Adresář projde `stat` bez potíží, takže bez téhle kontroly se za něj
      // stihne rezervovat kredit a teprve `readFile` spadne na EISDIR.
      if (!info.isFile()) fail(`není to soubor: ${path}`, "cli_file_not_found");
      const fileName = basename(path);
      return {
        path,
        fileName,
        contentType: contentTypeFor(fileName),
        sizeBytes: info.size,
      };
    }),
  );

  // Náhodný klíč chrání jen proti opakovanému doručení TOHOTO volání, ne proti
  // ručnímu spuštění znovu: to by dostalo nový klíč a strhlo kredity podruhé.
  // Kdo spouští CLI ze skriptu nebo z cronu a chce, aby byl opakovaný běh
  // bezpečný, musí klíč dodat sám přes --idempotency-key a při opakování ho
  // použít stejný.
  const key = idempotencyKey ?? crypto.randomUUID();

  const prepared = await api<CreateUploadResponse>(UPLOAD_ENDPOINT[kind], {
    method: "POST",
    headers: { "Idempotency-Key": key },
    body: JSON.stringify({
      ...(unitId ? { accountingUnitId: unitId } : {}),
      files: descriptors.map(({ fileName, contentType, sizeBytes }) => ({
        fileName,
        contentType,
        sizeBytes,
      })),
    }),
  });

  // Párování je poziční, tak ať se to pozná, kdyby to server někdy přestal
  // dodržovat: jinak by CLI tiše poslalo obsah jednoho souboru na adresu
  // vydanou pro jiný a uživatel by dostal doklad pod cizím jménem.
  if (prepared.uploads.length !== descriptors.length) {
    fail(
      `server vrátil ${prepared.uploads.length} adres na ${descriptors.length} souborů`,
      "cli_unexpected",
    );
  }
  const mismatch = prepared.uploads.findIndex(
    (upload, i) => upload.fileName !== descriptors[i].fileName,
  );
  if (mismatch !== -1) {
    fail(
      `adresa č. ${mismatch + 1} patří souboru ${prepared.uploads[mismatch].fileName}, ne ${descriptors[mismatch].fileName}`,
      "cli_unexpected",
    );
  }

  // Klíčem je `uploadId`, ne jméno souboru: `doklady/leden/faktura.pdf` a
  // `doklady/unor/faktura.pdf` mají stejný `basename`, takže podle jména by se
  // neúspěch jednoho přilepil i tomu druhému a množina by je navíc sloučila do
  // jednoho prvku, čímž by přestal sedět počet.
  const failed = new Set<string>();
  let nextUpload = 0;
  const sendNextUploads = async () => {
    for (;;) {
      // Bezpečné bez zámku: mezi čtením a zvýšením není `await`, takže si dva
      // pracovníci nemůžou sáhnout na stejný index.
      const index = nextUpload++;
      if (index >= prepared.uploads.length) return;
      const source = descriptors[index];
      if (!(await putFile(prepared.uploads[index].uploadUrl, source))) {
        failed.add(prepared.uploads[index].uploadId);
      }
    }
  };
  await Promise.all(Array.from({ length: PUT_CONCURRENCY }, sendNextUploads));

  const uploaded = prepared.uploads.length - failed.size;
  if (uploaded === 0) {
    // Čekat by znamenalo sledovat ukazatel až do úklidu po 30 minutách.
    // Jisté to ale není: odpověď úložiště se mohla ztratit, nebo první běh se
    // stejným klíčem prošel a adresy mezitím vypršely. Proto id dávky.
    fail(
      `nahrání se u žádného souboru nepotvrdilo. Než to zkusíte znovu, ověřte dávku: ctenifaktur status ${prepared.batchId}. Za soubory, které nedorazily, se kredity vrátí automaticky`,
      "cli_upload_failed",
    );
  }

  // Zahodit se to nesmí ani v `--json`: je to jediné místo, kde id dávky zazní
  // hned — běh, který někdo po půl hodině zabije, je pak pořád dohledatelný
  // přes `status`, místo aby se dávka nahrála a zaplatila podruhé.
  note(`Dávka ${prepared.batchId}, zpracovávám ${filesLabel(uploaded)}…`);
  await pollUntilDone(prepared.batchId, failed);
}

/**
 * @param notUploaded `uploadId` nahrání, která se vůbec nedostala do úložiště.
 *
 * Bez nich by CLI po jednom neúspěšném `PUT` čekalo skoro půl hodiny: dávka se
 * do konečného stavu dostane až poté, co takové nahrání zahodí úklid po
 * vypršení lhůty. My ale víme hned tady, že už nedorazí, takže se čeká jen na
 * soubory, které opravdu odešly, a ve výpisu se nehlásí jako rozpracované.
 */
async function pollUntilDone(
  batchId: string,
  notUploaded: ReadonlySet<string> = new Set(),
): Promise<void> {
  // Zpracování jednoho dokladu trvá desítky sekund, takže vteřinový polling by
  // jen pálil rate limit. Strop drží CLI použitelné i u velkých dávek.
  const started = Date.now();
  const TIMEOUT_MS = 30 * 60 * 1000;

  // Dávka je v tuhle chvíli zaplacená a běží na serveru, takže každý konec
  // tady je konec čekání, ne konec zpracování. Bez téhle věty vypadá vyčerpaný
  // limit jako ztracená dávka a uživatel ji nahraje a zaplatí podruhé.
  const hint = `Dávka běží na serveru dál, výsledek zjistíte příkazem: ctenifaktur status ${batchId}`;

  for (;;) {
    const batch = await api<BatchStatus>(`/batches/${batchId}`, {}, hint);
    if (TERMINAL.has(batch.status)) {
      printBatch(batch, notUploaded);
      // `completed_with_failures` je taky neúspěch, jen částečný. Vracet 0 by
      // znamenalo, že cron nebo import kolem CLI považuje dávku, ve které se
      // část dokladů nezpracovala, za vyřízenou, a nikdo se o chybějící doklady
      // nedozví. Výpis výš říká, který soubor to byl. Přes `exitCode`, ne
      // `process.exit`: ten by proces ukončil dřív, než se dopíše stdout, a
      // s ním by u velké dávky zmizela zaplacená id dokladů.
      if (batch.status !== "completed") process.exitCode = 1;
      return;
    }

    if (notUploaded.size > 0) {
      // Počítají se jen nahrání, která opravdu odešla. Bez té podmínky se
      // nedoručené započítalo dvakrát — jednou do `settled`, podruhé odečtením
      // od počtu — a jakmile ho úklid na serveru označil za `failed`, což je
      // jeho běžný konec, čekání skončilo i pro soubor, který dorazil a zrovna
      // se vytěžoval. Přesně to, co komentář nad funkcí slibuje, že nenastane.
      const settled = batch.uploads.filter(
        (upload) =>
          !notUploaded.has(upload.uploadId) &&
          (upload.status === "completed" || upload.status === "failed"),
      ).length;
      if (settled >= batch.uploads.length - notUploaded.size) {
        printBatch(batch, notUploaded);
        process.exitCode = 1;
        return;
      }
    }

    if (Date.now() - started > TIMEOUT_MS) {
      fail(`dávka ${batchId} se nedokončila do 30 minut, stav: ${batch.status}`, "cli_timeout");
    }
    await sleep(5000);
  }
}

/**
 * @param notUploaded `uploadId` nahrání, u kterých `PUT` selhal a server o nich
 *   ještě neví. Visí na `pending`, dokud je nezahodí úklid, takže bez téhle
 *   množiny by se hlásila jako rozpracovaná, přestože už nedorazí.
 */
function printBatch(batch: BatchStatus, notUploaded: ReadonlySet<string> = new Set()): void {
  // Odpověď serveru tak, jak přišla, jen s dopsaným tím, co ví zatím jen CLI.
  // Per-soubor řádky na stderr se v tomhle režimu vynechávají: dokument je nese
  // všechny, takže by je jen zdvojily.
  if (jsonMode) return printJson(withNotUploaded(batch, notUploaded));

  for (const upload of batch.uploads) {
    if (upload.status === "completed") {
      console.log(`${upload.fileName}: ${upload.documentIds.join(", ")}`);
    } else if (RUNNING.has(upload.status) && !notUploaded.has(upload.uploadId)) {
      // `status` se volá i na rozpracovanou dávku, na to je ten příkaz. Hlásit
      // u nedokončeného souboru „selhalo" by poslalo uživatele nahrávat znovu
      // něco, co se zrovna zpracovává, a zaplatit to podruhé. Jde to na chybový
      // výstup, aby na stdout zůstaly jen řádky s id, které jdou rourou dál.
      console.error(`${upload.fileName}: zpracovává se`);
    } else if (notUploaded.has(upload.uploadId)) {
      console.error(`${upload.fileName}: selhalo (upload_not_received)`);
    } else {
      console.error(`${upload.fileName}: selhalo (${upload.errorCode ?? upload.status})`);
    }
    // Na chybový výstup, aby se `status` dal rourou poslat rovnou do exportu a
    // upozornění přitom neuteklo. Bez něj vypadá useknutá dávka jako hotová.
    if (upload.incomplete) {
      const { discarded, unparsed } = upload.incomplete;
      const parts = [
        discarded > 0 ? `nezpracováno: ${discarded}` : "",
        unparsed > 0 ? `bez vytěžených dat: ${unparsed}` : "",
      ].filter(Boolean);
      console.error(`${upload.fileName}: neúplné (${parts.join(", ")})`);
    }
  }
  // Druh se vypisuje jen u výpisů: ta id patří do `export-statement`, ne do
  // `export`, a bez téhle věty to z výpisu id nepozná ani člověk, ani skript
  // kolem CLI. U dokladů je druh výchozí a řádek navíc by jen šuměl.
  console.log(
    batch.kind === "bank-statements"
      ? `Stav dávky: ${batch.status} (bankovní výpisy)`
      : `Stav dávky: ${batch.status}`,
  );
}

/**
 * Dávka tak, jak ji vidí server, plus to jediné, co ví jen CLI: nahrání, jehož
 * `PUT` do úložiště nedorazil.
 *
 * Server je vede jako `pending`, dokud jim po vypršení lhůty nedopíše
 * `upload_not_received` úklid. Dopsat mu to o půl hodiny dřív není bohatší tvar
 * než odpověď API: je to tatáž hodnota z téhož číselníku, jen dřív. Textový
 * výpis dělá totéž od začátku, jen slovy.
 */
function withNotUploaded(batch: BatchStatus, notUploaded: ReadonlySet<string>): BatchStatus {
  // Přepisují se jen nahrání, o kterých server ještě nerozhodl. Když je uzavřel
  // sám, ví toho víc než my: `completed` znamená, že soubor nakonec dorazil —
  // třeba se povedl `PUT`, jehož odpověď se cestou ztratila — a přepsat ho na
  // `failed` by zahodilo id dokladů, které vznikly a jsou zaplacené. `failed`
  // zase nese vlastní důvod, přesnější než naše domněnka. Textový výpis dává
  // hotovému nahrání přednost úplně stejně.
  const stuck = new Set(
    batch.uploads
      .filter((upload) => notUploaded.has(upload.uploadId) && RUNNING.has(upload.status))
      .map((upload) => upload.uploadId),
  );
  if (stuck.size === 0) return batch;

  const movedFrom = (status: string) =>
    batch.uploads.filter((upload) => stuck.has(upload.uploadId) && upload.status === status).length;

  return {
    ...batch,
    uploads: batch.uploads.map((upload) =>
      stuck.has(upload.uploadId)
        ? { ...upload, status: "failed", errorCode: "upload_not_received" }
        : upload,
    ),
    // `counts` musí jít s tím: dokument, ve kterém je `failed: 0` a přitom
    // nahrání se stavem `failed`, si odporuje sám se sebou, a `counts.failed`
    // je ta nejpřirozenější otázka „selhalo něco?". Server takovou dvojici
    // nikdy nepošle, úklid přepisuje obojí naráz.
    counts: {
      ...batch.counts,
      pending: (batch.counts.pending ?? 0) - movedFrom("pending"),
      processing: (batch.counts.processing ?? 0) - movedFrom("processing"),
      failed: (batch.counts.failed ?? 0) + stuck.size,
    },
  };
}

async function cmdStatus(batchId?: string): Promise<void> {
  if (!batchId) fail("zadejte id dávky", "cli_usage");
  const batch = await api<BatchStatus>(`/batches/${batchId}`);
  printBatch(batch);
  // Stejná úmluva jako u `upload`: hotová dávka, ve které něco selhalo, nesmí
  // skriptu kolem CLI vyjít jako v pořádku. Rozpracovaná dávka selhání není,
  // proto se nula vrací i pro `pending` a `processing`.
  if (TERMINAL.has(batch.status) && batch.status !== "completed") process.exitCode = 1;
}

/**
 * Upozornění k hotovému exportu. Tělo odpovědi je soubor, takže jdou
 * v hlavičkách.
 */
interface ExportWarnings {
  /** Bez hodnoty, když počet server neposlal: to není totéž co nula. */
  warningCount?: number;
  /** Může jich být míň než `warningCount`, server dlouhý seznam krátí od konce. */
  warnings?: string[];
  /** Jen `true`. Chybějící hlavička neznamená, že jsou čísla jedinečná. */
  statementNumberCollision?: true;
}

/**
 * „Faktura #2“ i „KASTNER Stereo, faktura #2“ je doklad, „Položka #2“ je řádek
 * dokladu. Neznámé slovo proto zůstává, jak je: cizí id by poslalo opravu jinam.
 */
const DOCUMENT_ORDER =
  /^((?:Faktura|Doklad|Pokladní doklad|(?:Vystavená |Přijatá )?[Oo]bjednávka|Závazek|Pohledávka|[^#:,]+, faktura) )#(\d+)(?=[:,])/;

/** Místo pořadí v požadavku ukáže id dokladu, na kterém jde upozornění dohledat. */
function nameDocument(text: string, ids: string[]): string {
  return text.replace(DOCUMENT_ORDER, (prefix, label: string, order: string) => {
    const id = ids[Number(order) - 1];
    return id === undefined ? prefix : `${label}${id}`;
  });
}

/**
 * `ids` jsou ta, která odešla v požadavku, ve stejném pořadí. Soubor je v tu
 * chvíli hotový, takže nečitelná hlavička nesmí shodit příkaz.
 */
function readExportWarnings(headers: Headers, ids: string[]): ExportWarnings {
  const result: ExportWarnings = {};
  if (headers.get("x-statement-number-collision") === "true") result.statementNumberCollision = true;

  const count = headers.get("x-export-warning-count");
  if (!count || !/^\d+$/.test(count)) return result;

  let texts: unknown;
  try {
    texts = JSON.parse(decodeURIComponent(headers.get("x-export-warnings") ?? "[]"));
  } catch {
    texts = [];
  }
  result.warningCount = Number(count);
  result.warnings = Array.isArray(texts)
    ? texts
        .filter((text): text is string => typeof text === "string")
        .map((text) => nameDocument(text, ids))
    : [];
  return result;
}

/** Vypisuje na chybový výstup, na stdout zůstává jen jméno souboru. */
function printExportWarnings(result: ExportWarnings): void {
  const { warningCount = 0, warnings = [], statementNumberCollision } = result;
  const lines: string[] = [];
  if (warningCount > 0) {
    lines.push(`Upozornění k exportu (${warningCount}):`);
    // Texty nesou údaje z dokladu, řídicí znaky z nich do terminálu nepatří.
    for (const text of warnings) lines.push(`  - ${text.replace(/\p{Cc}+/gu, " ")}`);
    const missing = warningCount - warnings.length;
    if (missing > 0) {
      lines.push(
        warnings.length > 0
          ? `  Další (${missing}) uvidíte při stejném exportu v aplikaci.`
          : "  Znění uvidíte při stejném exportu v aplikaci.",
      );
    }
  }
  if (statementNumberCollision) {
    lines.push(
      "Upozornění: výpis v jiné měně má stejné číslo výpisu pro export. Pro každou měnu založte v účetním programu vlastní účet.",
    );
  }
  if (lines.length > 0) writeAll(2, `${lines.join("\n")}\n`);
}

async function cmdExport(
  ids: string[],
  kind: UploadKind,
  format: string,
  output?: string,
): Promise<void> {
  const isStatement = kind === "statement";
  if (ids.length === 0) {
    fail(
      isStatement ? "zadejte alespoň jedno id výpisu" : "zadejte alespoň jedno id dokladu",
      "cli_usage",
    );
  }

  // Server opakovaná id vynechá a doklady v upozorněních čísluje až potom.
  const uniqueIds = [...new Set(ids)];

  // Doklady i výpisy mají vlastní endpoint a vlastní jméno pole. Poslat id
  // výpisů do exportu dokladů by skončilo na `not_found`, protože jsou to dvě
  // oddělené sady id.
  const response = await apiRequest(
    isStatement ? "/bank-statements/export" : "/documents/export",
    {
      method: "POST",
      body: JSON.stringify(
        isStatement ? { statementIds: uniqueIds, format } : { documentIds: uniqueIds, format },
      ),
    },
  );

  // Jméno bere z Content-Disposition, aby se soubor jmenoval stejně jako při
  // stažení z aplikace. Přes `basename`, protože je to hodnota z hlavičky:
  // `filename="../../.bashrc"` by jinak zapsalo mimo pracovní adresář. `--out`
  // se nechává tak, jak ho zadal uživatel, ten cestu volí schválně.
  const disposition = response.headers.get("content-disposition") ?? "";
  const suggested = /filename="([^"]+)"/.exec(disposition)?.[1];
  const target = output ?? (suggested ? basename(suggested) : `export-${format}`);

  await writeFile(target, Buffer.from(await response.arrayBuffer()));

  // Export nemá odpověď, kterou by šlo propustit: endpoint vrací bajty souboru,
  // ne JSON. Dokument proto nese jen to, co operace vyrobila: kam se zapsalo
  // a upozornění z hlaviček. `format` a id by jen vrátily volajícímu jeho
  // vlastní argumenty.
  const warnings = readExportWarnings(response.headers, uniqueIds);
  if (jsonMode) return printJson({ file: target, ...warnings });
  printExportWarnings(warnings);
  console.log(target);
}

/**
 * Verze balíčku se čte z `package.json` vedle `dist/`, ne z konstanty v kódu.
 * Konstanta by se rozešla s tím, co do `package.json` zapíše `npm version`,
 * a `ctenifaktur version` by pak hlásil něco jiného než `npm ls -g`, což je
 * přesně ta odpověď, kvůli které se na verzi člověk ptá. V tarballu je
 * `package.json` vždycky, i když ho `files` nevyjmenuje.
 */
async function packageVersion(): Promise<string> {
  const raw = await readFile(new URL("../package.json", import.meta.url), "utf8");
  return (JSON.parse(raw) as { version: string }).version;
}

function usage(): void {
  // Přes `note`, takže v `--json` jde na chybový výstup: `ctenifaktur --json`
  // bez příkazu je přesně to, co udělá obal, který si vlajku přidává naslepo,
  // a celá nápověda v češtině místo JSONu je pro něj horší odpověď než prázdno.
  note(`Čtení Faktur CLI
Nahrání dokladů a stažení exportů z příkazové řádky.

Příkazy:
  login [--key] [--no-browser]
    Vypíše ověřovací kód a otevře prohlížeč. Tam kód porovnáte, vyberete
    kancelář a co smí CLI dělat; klíč vznikne až po potvrzení a CLI si ho
    vyzvedne samo. Nic se nikam nevkládá.
    --no-browser prohlížeč neotevře, jen vypíše adresu; hodí se přes SSH.
    --key přepne na starou cestu a zeptá se na klíč vydaný ručně v aplikaci.
    Při psaní se klíč nevypisuje a nezůstane v historii shellu. Ze skriptu
    jde poslat rourou, to prohlížeč nepotřebuje taky:
    echo "$KLIC" | ctenifaktur login

  logout
    Smaže uložený klíč pro aktuální adresu API. Samotný klíč tím nezaniká,
    zneplatnit se dá jen v aplikaci.

  version
    Vypíše verzi CLI. Jde i jako --version.

  units
    Vypíše účetní jednotky. Z prvního sloupce vezmete id pro --unit.

  credits
    Kolik dokladů kancelář ještě zpracuje, rozpadlé na tarifní kvótu a
    kredity. Kvóta se obnovuje k uvedenému datu, kredity ne. U výpisů
    a dokladů nad 10 stran je to odhad, jejich cena se počítá podle stran.

  documents [--unit <id>] [--page <číslo>] [--limit <počet>]
    Vypíše uložené doklady od nejnovějších, i bez id dávky. Výpis obsahuje
    id, datum, název souboru, stav, archivaci a účetní jednotku. Na jednu
    stránku jde nejvýše 100 dokladů.

  upload <soubor...> [--unit <id>] [--idempotency-key <klíč>]
    Nahraje soubory a počká na vytěžení. U každého vypíše id vzniklých
    dokladů. Ze skenu s více doklady na jedné straně jich vznikne víc. PDF
    s několika fakturami za sebou se přečte jako jeden doklad, proto ho předem
    rozdělte. Bez --unit zůstanou doklady nezařazené a jednotku jim přiřadíte
    v aplikaci.
    Nahrání stojí kredit za každý vytěžený doklad. Doklad nad 10 stran stojí
    navíc kredit za každé další započaté 3 strany (24 stran = 6 kreditů).
    Doklad přečtený z ISDOC nebo jiného XML vloženého v PDF stojí vždy
    1 kredit, Pohoda XML stojí kredit za každých započatých 10 faktur.

  upload-statement <soubor...> [--unit <id>] [--idempotency-key <klíč>]
    Nahraje bankovní výpisy a počká na vytěžení. Bere PDF, obrázek, CSV
    report z platební brány nebo výpis Komerční banky ve formátu BEST
    (.okm, .kmo); z jednoho souboru může vzniknout víc výpisů. Zpracování
    stojí kredit za každé započaté 3 strany, CSV report i soubor BEST 1 kredit.
    Vlastní příkaz schválně: kdyby to byl přepínač u upload, zapomenout ho by
    znamenalo nechat výpis vytěžit jako fakturu.

  status <id-dávky>
    Zopakuje výpis dávky. Hodí se, když upload skončil dřív než zpracování;
    dávka běží dál na serveru a doklady se neztratí. U dávky výpisů to řekne,
    ať se id nepošlou do špatného exportu.

  export <id-dokladu...> --format <isdoc|pohoda|money-s3|abra-flexi|kastner-stereo> [--out <soubor>]
    Uloží hotový soubor a vypíše jeho jméno. Bez --out se jmenuje stejně jako
    při stažení z aplikace, s --out se existující soubor přepíše. Všechny
    doklady musí patřit jedné účetní jednotce. Pohoda, Money S3, ABRA Flexi
    i KASTNER Stereo vracejí vždy jedno XML, ISDOC u jednoho dokladu soubor
    .isdoc a u více dokladů ZIP. KASTNER Stereo bere v jednom exportu jen
    jednu agendu: přijaté faktury, vydané faktury, nebo objednávky.
    Upozornění k exportu jdou na chybový výstup. Soubor se přesto uloží
    a návratový kód zůstává 0, před importem je ale projděte.

  export-statement <id-výpisu...> --format <gpc|sepa-xml> [--out <soubor>]
    Uloží hotový soubor s bankovními výpisy. Víc výpisů dá jeden soubor v obou
    formátech. Na rozdíl od dokladů se výpisy nemusí shodovat v účetní
    jednotce. Formát čísla účtu se bere z nastavení v aplikaci.
    Oba formáty vyžadují číslo účtu. Sestava z platební brány ho na sobě nemá,
    takže u ní export projde teprve po doplnění účtu v aplikaci.
    Když má výpis v jiné měně stejné číslo výpisu pro GPC, vypíše upozornění
    na chybový výstup.

Přepínač pro celé CLI:
  --json
    Strojově čitelný výstup. U každého příkazu je pak na standardním výstupu
    právě jeden platný JSON dokument a nic jiného; průběh, varování i rady jdou
    na chybový výstup, včetně řádku Dávka <id>, kterým se běh zabitý časovým
    limitem dohledá zpátky. Přepínač smí stát kdekoli, před příkazem i za jeho
    argumenty.

    Obsahem dokumentu je tatáž odpověď, kterou vrací veřejné /api/v1, propuštěná
    beze změny — i s poli, která samo CLI nečte:
      units                vrací { "accountingUnits": [...] }
      credits              zůstatek tak, jak přišel
      documents            stránku { "documents", "total", "page", "limit" }
      status, upload,      celou dávku: status, counts a uploads[] s poli
      upload-statement     documentIds, incomplete a errorCode
      export               { "file", "warningCount", "warnings": [...] };
                           když je warningCount vyšší než počet textů, zbytek
                           uvidíte při stejném exportu v aplikaci
      export-statement     { "file" }, při stejném čísle výpisu v jiné měně
                           navíc "statementNumberCollision": true
      login                { "apiUrl", "loggedIn": true, "accountingUnitCount" },
                           u přihlášení přes prohlížeč navíc "workspace"
      logout               { "apiUrl", "loggedIn": false }
      version              { "version": "..." }
    Nahrání, jehož odeslání do úložiště selhalo, je v dávce označeno jako
    failed s errorCode upload_not_received a započítáno v counts, tedy tak, jak
    ho po vypršení lhůty označí i server.

    Chyba je taky dokument, a to obálka z API:
      { "error": { "code": "...", "message": "...", "details": ... } }
    Odmítnutý export přes mixed_accounting_units tak jde rozdělit podle details,
    ne podle textu. Kódy mají tři původy: z API (rate_limited, not_found,
    insufficient_scope a další, viz OpenAPI), http_<kód> u odpovědi, která
    obálku nenese vůbec (typicky 502 od brány před aplikací), a cli_ u chyb,
    které vzniknou tady a ne na serveru (cli_usage, cli_not_logged_in,
    cli_file_not_found, cli_upload_failed, cli_timeout, cli_network,
    cli_unexpected).

    Návratové kódy se nemění a bez přepínače se výpis nemění taky. Výjimkou je
    tahle nápověda: s --json jde na chybový výstup.

Příklad:
  ctenifaktur documents --unit 6a5b41d8e7c204f93a1b8e62
  ctenifaktur upload doklady/*.pdf --unit 6a5b41d8e7c204f93a1b8e62
  ctenifaktur export e48428a7-52af-4dc2-981f-dfba661a71ae \\
      af668802-4304-4623-9ec4-fd89293e69e0 --format pohoda --out import.xml
  ctenifaktur upload-statement vypis-07.pdf
  ctenifaktur export-statement 0f9c1d64-1f2f-4d0e-9a1c-6b1d2b7e5a11 \\
      --format gpc --out vypis.gpc
  ctenifaktur --json status 7da58615-dcac-4a15-9443-d836b7d8cec7 \\
      | jq -r '.uploads[] | select(.errorCode) | "\\(.fileName) \\(.errorCode)"'

Přihlášení:
  ctenifaktur login otevře prohlížeč a klíč vydá za vás. Klíč se uloží s právy
  0600 do ~/.config/ctenifaktur/credentials.json, zvlášť pro každou adresu API,
  a v aplikaci ho najdete pojmenovaný podle tohohle stroje v sekci Tým a
  nastavení, část API klíče. Tam ho taky zneplatníte.
  K vydání klíče stačí oprávnění spravovat tým, v každém tarifu i v bezplatném.
  Do CI nebo do kontejneru vydejte klíč v aplikaci ručně a předejte ho
  proměnnou CF_API_KEY nebo rourou do ctenifaktur login.

Proměnné prostředí:
  CF_API_KEY   klíč; má přednost před uloženým, hodí se v CI a v kontejneru
  CF_API_URL   adresa API, výchozí https://ctenifaktur.cz

Návratové kódy:
  0   dávka doběhla celá, u status i dávka, která ještě běží
  1   chyba, nebo dávka doběhla jen zčásti (stav completed_with_failures);
      úspěšné doklady z výpisu výš platí a jdou exportovat

Limity:
  25 MB na soubor, 300 souborů na dávku, 100 dokladů na stránku seznamu,
  500 dokladů na jeden export dokladů a 100 výpisů na jeden export výpisů.
  PDF s dokladem smí mít nejvýš 40 stran a Pohoda XML nejvýš 500 faktur.
  Větší soubor rozdělte, jinak skončí chybou processing_failed. Nic se za něj
  neúčtuje. Limit stran neplatí pro výpisy ani pro PDF, u kterého údaje
  přečteme z vloženého ISDOC nebo jiného XML.

Limit požadavků:
  Počítá se na klíč a minutu. Když se vyčerpá, CLI počká podle hlavičky
  Retry-After a zkusí to znovu. Když ani opakování nestačí, běh skončí chybou,
  ale zaplacená dávka běží na serveru dál a dojdete si pro ni příkazem
  ctenifaktur status <id-dávky>.

Opakované spuštění:
  Ze skriptu nebo z cronu předejte vlastní --idempotency-key a při opakování
  použijte tentýž. Jinak se doklady zpracují a zaplatí podruhé. Klíč platí
  24 hodin, adresy pro nahrání jen 15 minut. Opakování po 15 minutách skončí
  chybou cli_upload_failed, i když první běh prošel. Než zvolíte nový
  klíč, ověřte dávku z té chyby příkazem ctenifaktur status <id-dávky>.

Dokumentace:
  https://ctenifaktur.cz/napoveda/api/pripojeni-pres-api
  https://ctenifaktur.cz/api/v1/openapi.json`);
}

/**
 * Přepínače, za kterými stojí hodnota. `takeSwitch` je musí znát, aby
 * neodloupl přepínač stojící na jejím místě. Jméno si z toho seznamu bere
 * i `takeFlag`, takže nový přepínač s hodnotou neprojde kompilací, dokud se
 * sem nedopíše — a seznam nemůže tiše zestárnout.
 */
const VALUE_FLAGS = ["unit", "page", "limit", "idempotency-key", "format", "out"] as const;
const VALUE_FLAG_ARGS = new Set<string>(VALUE_FLAGS.map((name) => `--${name}`));

/** Odloupne `--jméno hodnota` z argumentů a vrátí zbytek jako poziční. */
function takeFlag(args: string[], name: (typeof VALUE_FLAGS)[number]): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  // Bez téhle kontroly by `--unit --idempotency-key klic` nastavilo jednotku na
  // řetězec `--idempotency-key` a klíč zahodilo, obojí tiše.
  if (value === undefined || value.startsWith("--")) {
    fail(`chybí hodnota pro --${name}`, "cli_usage");
  }
  args.splice(index, 2);
  return value;
}

/**
 * Odloupne přepínač bez hodnoty. Na rozdíl od `takeFlag` za ním nic
 * nenásleduje, takže se jen vyjme, ať stál kdekoli: `--json` má fungovat před
 * příkazem i za jeho argumenty.
 */
function takeSwitch(args: string[], name: string): boolean {
  let found = false;
  for (;;) {
    // Vynechá se výskyt stojící hned za přepínačem s hodnotou: tam je na místě
    // té hodnoty a odloupnout ho znamená, že `takeFlag` místo chybějící hodnoty
    // spolkne argument za ním. `upload --idempotency-key --json a.pdf b.pdf` by
    // pak poslalo `a.pdf` jako klíč, nahrálo jediný soubor a skončilo nulou —
    // účtovaný příkaz, který tiše udělá něco jiného, než co mu kdo zadal.
    // Když zůstane stát, ohlásí se chybějící hodnota, jak se má. Rozhoduje
    // `VALUE_FLAG_ARGS`, ne prosté `--` na začátku: za přepínačem bez hodnoty
    // žádná hodnota nechybí, takže `--help --json` se má odloupnout a psát
    // nápovědu na stderr, kam pod `--json` patří všechno kromě dokumentu.
    const index = args.findIndex(
      (arg, i) => arg === `--${name}` && !(i > 0 && VALUE_FLAG_ARGS.has(args[i - 1])),
    );
    if (index === -1) return found;
    args.splice(index, 1);
    found = true;
  }
}

/**
 * Po odloupnutí známých přepínačů nesmí zbýt žádný další.
 *
 * Jen je vyfiltrovat a jet dál je horší než se zastavit: přepínač zmizí, ale
 * hodnota za ním propadne mezi poziční argumenty. `upload faktura.pdf --out
 * export.xml`, tedy záměna s exportem, by tak nahrálo a zaplatilo i
 * `export.xml`; u exportu by se z hodnoty stalo id navíc.
 */
function rejectUnknownFlags(args: string[]): void {
  const unknown = args.find((arg) => arg.startsWith("--"));
  if (unknown) fail(`neznámý přepínač: ${unknown}`, "cli_usage");
}

async function main(): Promise<void> {
  // Odloupne se z celých argumentů, ještě než se z nich vezme příkaz: jinak by
  // `ctenifaktur --json status <id>` hledalo příkaz jménem `--json`.
  const args = process.argv.slice(2);
  jsonMode = takeSwitch(args, "json");
  const [command, ...rest] = args;

  if (!command || command === "help" || command === "--help") {
    usage();
    return;
  }
  // Před `assertSecureApiUrl`: na verzi se člověk ptá i tehdy, když má rozbité
  // `CF_API_URL`, a bez klíče taky. Přepínač i příkaz, ať to sedne na obojí
  // zvyklost; `--help` to má stejně.
  if (command === "version" || command === "--version") {
    const version = await packageVersion();
    if (jsonMode) return printJson({ version });
    console.log(version);
    return;
  }
  // Před `login` taky: klíč se nemá poslat na `http://` vzdálený server ani
  // tehdy, když ho uživatel teprve zadává.
  assertSecureApiUrl(API_URL);

  if (command === "login") {
    const pasteKey = takeSwitch(rest, "key");
    const noBrowser = takeSwitch(rest, "no-browser");
    rejectUnknownFlags(rest);
    if (rest.length > 0) fail("příkaz login nepřijímá poziční argumenty", "cli_usage");
    return cmdLogin(pasteKey, noBrowser);
  }
  if (command === "logout") return cmdLogout();

  // Prostředí má přednost před uloženým klíčem, aby si CI a kontejnery mohly
  // vnutit svůj, aniž by se v nich muselo přihlašovat.
  apiKey = process.env.CF_API_KEY || (await readCredentials())[API_URL];
  if (!apiKey) {
    fail(`nejste přihlášeni k ${API_URL}, spusťte ctenifaktur login`, "cli_not_logged_in");
  }

  switch (command) {
    case "units":
      return cmdUnits();
    case "credits":
      return cmdCredits();
    case "documents": {
      const unit = takeFlag(rest, "unit");
      const page = takeFlag(rest, "page");
      const limit = takeFlag(rest, "limit");
      rejectUnknownFlags(rest);
      if (rest.length > 0) fail("příkaz documents nepřijímá poziční argumenty", "cli_usage");
      return cmdDocuments(unit, page, limit);
    }
    case "upload":
    case "upload-statement": {
      // `takeFlag` mutuje `rest`, takže po něm v něm zbývají jen poziční
      // argumenty a případný přepínač, který neznáme.
      const unit = takeFlag(rest, "unit");
      const key = takeFlag(rest, "idempotency-key");
      rejectUnknownFlags(rest);
      return cmdUpload(
        rest,
        command === "upload-statement" ? "statement" : "document",
        unit,
        key,
      );
    }
    case "status":
      return cmdStatus(rest[0]);
    case "export":
    case "export-statement": {
      const format = takeFlag(rest, "format");
      const output = takeFlag(rest, "out");
      // Dřív než hlášení o chybějícím --format: u překlepu (`--frmat gpc`) je
      // jméno toho přepínače užitečnější odpověď než „chybí --format".
      rejectUnknownFlags(rest);
      if (!format) fail("chybí --format", "cli_usage");
      return cmdExport(
        rest,
        command === "export-statement" ? "statement" : "document",
        format,
        output,
      );
    }
    default:
      fail(`neznámý příkaz: ${command}`, "cli_usage");
  }
}

/**
 * Nedostupný server, vypnutá síť, špatné DNS nebo vypršený časový limit skončí
 * odmítnutým příslibem. Bez tohohle by z toho Node udělal neodchycenou výjimku
 * a vypsal `TypeError: fetch failed` se zásobníkem z undici, což vypadá jako
 * pád nástroje, ne jako nedostupná protistrana.
 */
main().catch((error: unknown) => {
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || name === "TimeoutError") {
    fail(`server neodpověděl včas: ${API_URL}`, "cli_timeout");
  }
  // `fetch` hlásí každý výpadek spojení jako `TypeError: fetch failed` a to
  // konkrétní (ECONNREFUSED, ENOTFOUND) schová do `cause`. Bez ní by hláška
  // neřekla, jestli je vypnutá síť, nebo jen překlep v adrese.
  if (error instanceof TypeError && error.message === "fetch failed") {
    const detail = error.cause instanceof Error ? `: ${error.cause.message}` : "";
    fail(`spojení se serverem selhalo${detail} (${API_URL})`, "cli_network");
  }
  // Všechno ostatní je chyba na naší straně, třeba nezapsatelný cílový soubor.
  // Tvrdit i u ní, že selhalo spojení, by poslalo hledání úplně jinam.
  fail(
    `neočekávaná chyba: ${error instanceof Error ? error.message : String(error)}`,
    "cli_unexpected",
  );
});
