/**
 * The Legal dialog's facts about this server. The privacy and security text in index.html has slots that
 * are filled from the running configuration, so the notice says what this server actually does: how long
 * uploaded traces are kept and where, which AI service (if any) receives data and the host in between when the
 * requests do not go to the provider's own address, who can get in (access key,
 * sign-in, this computer only, or no sign-in on a test server), which cookies are involved (none from this
 * server; a sign-in service sets its own), the same in one sentence for the storage notice bar, and the
 * terms version the page asks a person to agree to. Every slot text is fixed here; only whole numbers (the minutes, and
 * with a database the most traces and bytes one person keeps), the operator's name and contact, and the AI endpoint's host
 * come from the configuration (each checked at startup, and escaped), and nothing from a request or a file reaches the page
 * this way.
 */
import { createHash } from 'node:crypto';
import { ANTHROPIC_HOST, BEDROCK_MANTLE_URL_RE, reviewAvailable, type Config } from '../config.js';
import type { GatePreset } from '../http/gate.js';
import { TERMS_VERSION } from './terms.js';

export interface LegalFacts {
  /** TRACE_TTL_MIN. */
  ttlMin: number;
  /** PERSIST_DIR is set: traces are also written to disk. */
  onDisk: boolean;
  /** A database keeps the traces (DATABASE_URL): then ttlMin is TRACE_RETENTION_DAYS and quota TRACE_QUOTA_PER_PERSON. */
  db: boolean;
  /** With a database: the most traces one person or key keeps. */
  quota: number | null;
  /** With a database: the most bytes of trace files one person or key keeps (TRACE_BYTES_PER_PERSON); 0 is no byte limit. */
  bytesQuota: number | null;
  /** The AI service that receives data, or 'off' when none is set up (no provider, or no key). */
  ai: 'anthropic' | 'bedrock_mantle' | 'off';
  /**
   * The host the requests to the AI service go to when it is not the provider's own address (api.anthropic.com, or
   * bedrock-mantle.<region>.api.aws), else null: in production a host named in AI_ALLOWED_HOSTS that the base URL points at
   * (a gateway), outside production any host the base URL names. A host listed in AI_ALLOWED_HOSTS that the base URL does
   * not use receives nothing and changes nothing. URL.host form (lower case, punycode, no default port). The Privacy text
   * says only that a service sits in between, never this host: the Legal dialog is readable before sign-in.
   */
  aiVia: string | null;
  /** The AI second opinion is available (Anthropic only). */
  review: boolean;
  /** AUTH_MODE. */
  auth: Config['auth']['mode'];
  /** AUTH_PROXY with AUTH_MODE=proxy: the sign-in service in front of this server, else null. */
  gate: GatePreset | null;
  /** The account services a person signs in with behind the gate, when the configuration says (AUTH_PROXY=oidc, iap). */
  idp: Array<'Microsoft' | 'Google'>;
  /** LEGAL_NAME: who offers this copy (checked at startup: letters, digits, spaces and . , & ' ( ) - only). */
  vendor: string;
  /** CONTACT_EMAIL: where to write about the terms, a person's data or a security problem (checked at startup). */
  contact: string;
}

export function legalFacts(config: Config): LegalFacts {
  const ai = config.ai.provider !== 'off' && config.ai.apiKey ? config.ai.provider : 'off';
  return {
    ttlMin: Math.round(config.traceTtlMs / 60_000),
    onDisk: !!config.persistDir,
    db: config.traceStore === 'database',
    quota: config.traceStore === 'database' ? config.traceMaxPerKey : null,
    bytesQuota: config.traceStore === 'database' && config.database ? config.database.bytesPerPerson : null,
    ai,
    aiVia: aiViaOf(config, ai),
    review: reviewAvailable(config).available,
    auth: config.auth.mode,
    gate: config.auth.mode === 'proxy' && config.auth.gate ? config.auth.gate.preset : null,
    idp: idpOf(config),
    vendor: config.legal.name,
    contact: config.legal.contact,
  };
}

function aiViaOf(config: Config, ai: LegalFacts['ai']): string | null {
  if (ai === 'off') return null;
  let u: URL;
  try {
    u = new URL(config.ai.baseUrl);
  } catch {
    return null;
  }
  const own = ai === 'anthropic' ? u.host === ANTHROPIC_HOST : BEDROCK_MANTLE_URL_RE.test(config.ai.baseUrl);
  return own ? null : u.host;
}

function idpOf(config: Config): LegalFacts['idp'] {
  const g = config.auth.mode === 'proxy' ? config.auth.gate : null;
  if (!g) return [];
  if (g.preset === 'iap') return ['Google'];
  if (g.preset !== 'oidc') return [];
  return [...(g.entra ? (['Microsoft'] as const) : []), ...(g.google ? (['Google'] as const) : [])];
}

/** 2147483648 -> "2 GiB", 524288000 -> "500 MiB", 1500000000 -> "1,500,000,000 bytes": exact, never rounded. */
export function bytesText(n: number): string {
  if (n % 1024 ** 3 === 0) return `${n / 1024 ** 3} GiB`;
  if (n % 1024 ** 2 === 0) return `${n / 1024 ** 2} MiB`;
  return `${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} bytes`;
}

/** 60 -> "1 hour", 90 -> "90 minutes", 2880 -> "2 days". */
export function ttlText(min: number): string {
  const n = (v: number, one: string) => `${v} ${one}${v === 1 ? '' : 's'}`;
  if (min % 1440 === 0) return n(min / 1440, 'day');
  if (min % 60 === 0) return n(min / 60, 'hour');
  return n(min, 'minute');
}

const LINKS = {
  anthropicTerms: 'https://www.anthropic.com/legal/commercial-terms',
  anthropicPrivacy: 'https://www.anthropic.com/legal/privacy',
  awsTerms: 'https://aws.amazon.com/service-terms/',
  awsPrivacy: 'https://aws.amazon.com/privacy/',
};
const ext = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

function retention(f: LegalFacts): string {
  const ttl = ttlText(f.ttlMin);
  if (f.db) {
    // Where the traces are, for how long, and what is kept about a person. The full text (what administrators see, how to
    // delete one's own data) is the plan's step I12.
    return (
      `<p>Trace files you upload are kept so they can be analyzed and opened again: in this server's database and its file storage. ` +
      `Other users of the service cannot open them; the people who run the database and its backups can. ` +
      `Each one is deleted ${ttl} after it was last uploaded (uploading the same file again restarts the clock), or when you delete it. ` +
      (f.bytesQuota
        ? `One person keeps at most ${f.quota} traces and ${bytesText(f.bytesQuota)} of trace files: past either, a new upload is refused, and nothing is deleted to make room. `
        : `One person keeps at most ${f.quota} traces, with no limit on their total size: past that, a new upload is refused, and nothing is deleted to make room. `) +
      `Labels and events you add, and the expected length you give for a trace, are deleted with the trace.</p>` +
      `<p>Each trace's record also holds when it was last opened. Each server instance also keeps the analysis of a trace it opened in its memory for up to an hour: after a delete, the instance that deleted it drops it unless another trace uses the same file, and another instance can still hold it for that hour. For each person who signs in, the database also keeps the account id the sign-in service gives (its issuer and subject), the email and name it states, the role worked out from them and where that role came from, the account's status (in use, or turned off by an administrator), when it was first seen and the last day it was used. These records are not deleted yet, not even when your traces are.</p>`
    );
  }
  if (f.onDisk) {
    return (
      `<p>Trace files you upload are kept so they can be analyzed: in the server's memory, and on its disk in files only the server can read. ` +
      `Each one is deleted from disk ${ttl} after it was uploaded (uploading the same file again restarts the clock). ` +
      `The memory copy can be dropped sooner when the server needs room. Labels and events you add, and the expected length you give for a trace, are deleted with the trace.</p>`
    );
  }
  return (
    `<p>Trace files you upload are kept only in the server's memory so they can be analyzed, never on its disk. ` +
    `Each one is deleted ${ttl} after it was uploaded (uploading the same file again restarts the clock), or sooner when the server restarts or needs room. ` +
    `Labels and events you add, and the expected length you give for a trace, are deleted with the trace.</p>`
  );
}

function ai(f: LegalFacts): string {
  if (f.ai === 'off') {
    return '<p>This server has no AI service turned on. Nothing you upload or type is sent to an outside service.</p>';
  }
  const who =
    f.ai === 'anthropic'
      ? { intro: 'This server uses the Claude API from Anthropic, an outside AI company.', name: 'Anthropic', terms: ext(LINKS.anthropicTerms, 'commercial terms'), privacy: ext(LINKS.anthropicPrivacy, 'privacy policy') }
      : { intro: 'This server runs its AI model on Amazon Bedrock, a service of Amazon Web Services (AWS).', name: 'AWS', terms: ext(LINKS.awsTerms, 'service terms'), privacy: ext(LINKS.awsPrivacy, 'privacy notice') };
  const buttons = f.review ? '<b>Find the fault</b> or <b>Get a second opinion</b>' : '<b>Find the fault</b>';
  return (
    `<p>${who.intro} When you click ${buttons}, the server sends ${who.name} what the AI needs to explain the result:</p>` +
    '<ul>' +
    '<li>the note you typed and the expected length you entered;</li>' +
    '<li>the events and measurements the code found;</li>' +
    (f.review
      ? '<li>text stored in the file: with <b>Find the fault</b> this can include cable and fiber IDs, the A and B locations, the operator name, comments, the OTDR maker and the test date;</li>' +
        '<li><b>Get a second opinion</b> always sends the text it finds in the file (the file name, cable and fiber IDs, the A and B locations, the operator name, comments and the event comments stored in the file) and two pictures of the trace.</li>'
      : '<li>text stored in the file, which can include cable and fiber IDs, the A and B locations, the operator name, comments, the OTDR maker and the test date.</li>') +
    '</ul>' +
    (f.aiVia
      ? `<p>The server does not send this data to ${who.name}'s own address: it sends it to a service this server's operator set up in between (such as a gateway that passes it on to ${who.name}). ` +
        'That service receives the same data. Ask whoever runs this server who runs that service and what it keeps.</p>'
      : '') +
    `<p>${who.name} handles that data under its own ${who.terms} and ${who.privacy}. ` +
    'Changing the distance unit, measuring, grading and the reports never call the AI.</p>'
  );
}

function access(f: LegalFacts): string {
  const shell = 'Everything except this page itself, its logo, favicon and fonts, a health check and the security contact file';
  switch (f.auth) {
    case 'apikey':
      return (
        `<li><b>Who can get in.</b> ${shell} needs an access key. The server checks a key against a one-way fingerprint (a hash) of each key it was given, never logs or shows a key, and slows down repeated wrong keys (after about 10 quick wrong keys from one address, further wrong keys from it are refused for a while, and a right key still works); the keys themselves stay in the settings its operator gave it. ` +
        'Each trace belongs to the key that uploaded it, and no other key can see it. The page keeps your key only in the open tab and does not save it in your browser (your browser\'s password manager may offer to, which is your choice).</li>'
      );
    case 'proxy':
      return (
        `<li><b>Who can get in.</b> ${shell} needs you to sign in. The server trusts only the sign-in service's signed token, checks it on every request, and never trusts unsigned identity headers. ` +
        'Each trace belongs to the account that uploaded it, and no other account can see it.</li>'
      );
    case 'lan':
      return (
        '<li><b>Who can get in.</b> No sign-in: this server answers only devices on this home network, at the addresses it was set up for, and blocks other websites from using it through your browser. ' +
        'Anyone on the network can use it, including the AI features.</li>'
      );
    case 'local':
      return '<li><b>Who can get in.</b> This server runs in local mode: it answers only this computer, refuses requests from other machines, and blocks other websites from using it through your browser.</li>';
    default:
      return '<li><b>Who can get in.</b> This server is set up without sign-in, for testing only. Do not upload real data to it.</li>';
  }
}

const GATE_NAME: Record<GatePreset, string> = {
  alb: 'the AWS load balancer',
  cloudflare: 'Cloudflare Access',
  iap: 'Google Identity-Aware Proxy',
  oidc: 'the sign-in proxy',
};

/** Who sets a cookie: this server never does, and reads none; a sign-in service in front sets its own. */
function cookies(f: LegalFacts): string {
  if (f.auth === 'proxy' && f.gate) {
    const idp = f.idp.length ? f.idp.join(' or ') : 'the account service you sign in with, such as Microsoft or Google,';
    return (
      `<p><b>This server sets no cookie and reads none.</b> You reach it through a sign-in service, ${GATE_NAME[f.gate]}, which sets its own cookie in your browser to keep you signed in. ` +
      `While you sign in, ${idp} sets its own cookies too. Those cookies belong to those services and follow their own policies; this server sees only the signed proof of who you are that the sign-in service passes along with each request.</p>`
    );
  }
  const how =
    f.auth === 'apikey' ? 'You get in with an access key, not a cookie.'
    : f.auth === 'local' ? 'It answers only this computer, with no sign-in, so no sign-in cookie is involved.'
    : f.auth === 'lan' ? 'It answers only devices on this home network, with no sign-in, so no sign-in cookie is involved.'
    : 'It runs without sign-in, so no sign-in cookie is involved.';
  return `<p><b>This server sets no cookie and reads none.</b> ${how}</p>`;
}

/** The storage notice bar, in one or two sentences (the keys are listed in the Cookies and browser storage section). */
function notice(f: LegalFacts): string {
  const keep = 'This page keeps your choices (that you agreed to the terms, the unit, the theme, and that you saw this notice) in your browser\'s storage.';
  return f.auth === 'proxy' && f.gate
    ? `${keep} This server sets no cookies; the sign-in service sets its own to keep you signed in. No tracking, no ads.`
    : `${keep} No cookies, no tracking, no ads.`;
}

/** Text for the page: the configuration checks these settings, and this escapes them all the same. */
function esc(t: string): string {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
/** Who offers this copy: the party to the terms, named in the summary, the liability clause and the license grant. */
const vendor = (f: LegalFacts): string => esc(f.vendor);
/** The contact address as a mail link. */
const contact = (f: LegalFacts): string => `<a href="mailto:${esc(f.contact)}">${esc(f.contact)}</a>`;

/** The slots this server's settings fill (every slot but the version), in the order they are digested. */
const FILLED: Record<string, (f: LegalFacts) => string> = { retention, ai, access, cookies, notice, vendor, contact };

/**
 * The terms version this server asks a person to agree to: TERMS_VERSION (the fixed wording, pinned in
 * test/legal-terms.test.ts), then `+` and 8 hex of the sha256 of the texts its settings fill in (where traces are kept and
 * for how long, the AI service and the host in between, who can get in, the cookies, the notice, who offers this copy and
 * the contact). A setting that changes what the terms or the Privacy section say (an AI service turned on, an AI endpoint
 * on another host, a database, another retention, another LEGAL_NAME or CONTACT_EMAIL) is a new version, so the page asks
 * again and the
 * terms_accept record names the text that was shown.
 */
export function termsVersionOf(f: LegalFacts): string {
  const h = createHash('sha256');
  for (const [name, text] of Object.entries(FILLED)) h.update(name).update('\u0000').update(text(f)).update('\u0000');
  return `${TERMS_VERSION}+${h.digest('hex').slice(0, 8)}`;
}

const SLOTS: Record<string, (f: LegalFacts) => string> = { ...FILLED, version: termsVersionOf };

/** Fill the `<!--legal:NAME-->` slots. Throws when the template lost one, so the notice cannot go out half filled. */
export function fillLegal(html: string, f: LegalFacts): string {
  let out = html;
  for (const [name, text] of Object.entries(SLOTS)) {
    const token = `<!--legal:${name}-->`;
    if (!out.includes(token)) throw new Error(`page template is missing ${token}`);
    out = out.replaceAll(token, () => text(f));
  }
  return out;
}
