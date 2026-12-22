/**
 * Lecteur réseau WebDAV pour rDrive.
 *
 * Permet de "Connecter un lecteur réseau" sous Windows, ou "Se connecter au
 * serveur" (Cmd+K) sous macOS, et de manipuler ses fichiers rDrive comme un
 * disque : parcourir, ouvrir, copier, renommer, déplacer, supprimer.
 *
 * - Écoute sur son propre port (WEBDAV_PORT, 4100 par défaut), joignable par le
 *   VPN de la box : pas de certificat à gérer.
 * - Deux façons de se connecter :
 *   1. adresse personnelle secrète http://box:4100/k/<jeton>/ : aucun mot de
 *      passe demandé, aucun réglage sous Windows (qui refuse par défaut
 *      d'envoyer un mot de passe en HTTP). Le jeton s'obtient et se régénère
 *      sur la page http://box:4100/ (connexion email + mot de passe) ;
 *   2. email + mot de passe rDrive (LDAP) en authentification Basic : macOS,
 *      Linux, navigateurs, ou Windows après le réglage BasicAuthLevel=2.
 * - Toutes les opérations passent par les services de rDrive : droits d'accès,
 *   quota, renommage des doublons, corbeille, versions, antivirus.
 *
 * Arborescence exposée :
 *   /Mon Drive/...            (user_<id>)
 *   /Drive partagé/...        (root)
 *   /Partagés avec moi/...    (shared_with_me, lecture seule à la racine)
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import fs from "fs";
import pathModule from "path";
import http from "http";
import { PassThrough, Readable } from "stream";
import { pipeline } from "stream/promises";
import { getLogger } from "../../core/platform/framework";
import { executionStorage } from "../../core/platform/framework/execution-storage";
import PasswordEncoder from "../../utils/password-encoder";
import globalResolver from "../global-resolver";
import { DriveFile } from "../documents/entities/drive-file";
import { DriveExecutionContext } from "../documents/types";
import { ldapIntegration } from "../user/services/ldap-sync/ldap-integration";

const logger = getLogger("webdav");

const ROOTS: { name: string; id: (userId: string) => string; writable: boolean }[] = [
  { name: "Mon Drive", id: userId => `user_${userId}`, writable: true },
  { name: "Drive partagé", id: () => "root", writable: true },
  { name: "Partagés avec moi", id: () => "shared_with_me", writable: false },
];

const LIST_PAGINATION = { page_token: "0", limitStr: "100000" };
const TOKEN_PREFIX = "k";
const TOKEN_FILE =
  process.env.WEBDAV_TOKENS_FILE ||
  pathModule.join(process.env.STORAGE_LOCAL_PATH || "/tdrive/docker-data/files", ".webdav", "tokens.json");

/**
 * Jetons d'accès au lecteur réseau (un par utilisateur), conservés dans le
 * volume persistant de rDrive. Régénérer un jeton révoque l'ancienne adresse.
 */
export class TokenStore {
  private byUser: Record<string, string> = {};

  constructor(private file: string) {
    try {
      this.byUser = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      this.byUser = {};
    }
  }

  get(userId: string): string {
    return this.byUser[userId] || this.rotate(userId);
  }

  rotate(userId: string): string {
    this.byUser[userId] = randomBytes(24).toString("base64url");
    this.save();
    return this.byUser[userId];
  }

  findUser(token: string): string | null {
    const candidate = Buffer.from(token);
    for (const [userId, stored] of Object.entries(this.byUser)) {
      const expected = Buffer.from(stored);
      if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) return userId;
    }
    return null;
  }

  private save() {
    fs.mkdirSync(pathModule.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.byUser), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
const AUTH_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILED_PER_IP = 10;

type Session = { context: DriveExecutionContext; expires: number };
type Resource =
  | { kind: "server-root" }
  | { kind: "virtual"; id: string; name: string; writable: boolean }
  | { kind: "item"; item: DriveFile };

class HttpError extends Error {
  constructor(readonly status: number, message?: string) {
    super(message || http.STATUS_CODES[status]);
  }
}

export class WebDAVServer {
  private sessions = new Map<string, Session>();
  private failedLogins = new Map<string, { count: number; until: number }>();
  private locks = new Map<string, { token: string; expires: number }>();
  private passwordEncoder = new PasswordEncoder();
  private server?: http.Server;
  private tokens = webdavTokens;
  private tokenContexts = new Map<string, Session>();

  start(port: number) {
    this.server = http.createServer((req, res) => {
      executionStorage.run({} as any, () => {
        this.handle(req, res).catch(error => this.sendError(res, error, req));
      });
    });
    // Gros fichiers : pas de délai d'inactivité sur les requêtes longues
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
    this.server.keepAliveTimeout = 65_000;
    this.server.listen(port, "0.0.0.0", () => logger.info(`WebDAV server listening on :${port}`));
  }

  // ------------------------------------------------------------------ requêtes

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader("DAV", "1, 2");
    res.setHeader("MS-Author-Via", "DAV");

    if (req.method === "OPTIONS") {
      res.setHeader(
        "Allow",
        "OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, LOCK, UNLOCK",
      );
      res.setHeader("Content-Length", "0");
      return void res.writeHead(200).end();
    }

    const fullPath = this.parsePath(req.url || "/");
    let context: DriveExecutionContext | null;
    let path: string[];
    let base = "";

    if (fullPath[0] === TOKEN_PREFIX && fullPath.length >= 2) {
      // Adresse personnelle secrète : /k/<jeton>/...
      context = await this.authenticateToken(req, fullPath[1]);
      path = fullPath.slice(2);
      base = `/${TOKEN_PREFIX}/${encodeURIComponent(fullPath[1])}`;
    } else {
      context = await this.authenticate(req, res);
      if (!context) return;
      path = fullPath;
    }
    (req as any).davBase = base;

    // Page web (avec mot de passe) : affichage / régénération de l'adresse personnelle
    if (!base && path.length === 0 && req.method === "POST") {
      await this.readBody(req, 1024);
      this.tokens.rotate(context.user.id);
      res.setHeader("Location", "/");
      res.setHeader("Content-Length", "0");
      return void res.writeHead(303).end();
    }

    switch (req.method) {
      case "PROPFIND":
        return this.propfind(req, res, path, context);
      case "PROPPATCH":
        return this.proppatch(req, res, path);
      case "GET":
      case "HEAD":
        return this.get(req, res, path, context);
      case "PUT":
        return this.put(req, res, path, context);
      case "MKCOL":
        return this.mkcol(req, res, path, context);
      case "DELETE":
        return this.delete(res, path, context);
      case "MOVE":
      case "COPY":
        return this.moveOrCopy(req, res, path, context, req.method === "COPY");
      case "LOCK":
        return this.lock(req, res, path);
      case "UNLOCK":
        res.setHeader("Content-Length", "0");
        return void res.writeHead(204).end();
      default:
        throw new HttpError(405);
    }
  }

  // ------------------------------------------------------- authentification

  private async authenticate(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<DriveExecutionContext | null> {
    const ip = req.socket.remoteAddress || "";
    const blocked = this.failedLogins.get(ip);
    if (blocked && blocked.count >= MAX_FAILED_PER_IP && blocked.until > Date.now()) {
      throw new HttpError(429);
    }

    const header = req.headers.authorization || "";
    const match = /^Basic\s+(.+)$/i.exec(header);
    if (!match) return this.challenge(res);

    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    // Windows peut envoyer "DOMAINE\email" : on ne garde que la partie après "\"
    const login = decoded.slice(0, separator).split("\\").pop()!.trim().toLowerCase();
    const password = decoded.slice(separator + 1);
    if (separator < 0 || !login || !password) return this.challenge(res);

    const key = createHash("sha256").update(`${login}\u0000${password}`).digest("hex");
    const cached = this.sessions.get(key);
    if (cached && cached.expires > Date.now()) {
      return { ...cached.context, reqId: randomUUID(), method: req.method!, url: req.url! };
    }

    const context = await this.checkCredentials(login, password).catch(error => {
      logger.warn(`WebDAV login error for ${login}: ${error.message}`);
      return null;
    });

    if (!context) {
      const entry = this.failedLogins.get(ip) || { count: 0, until: 0 };
      entry.count = entry.until > Date.now() ? entry.count + 1 : 1;
      entry.until = Date.now() + 15 * 60 * 1000;
      this.failedLogins.set(ip, entry);
      logger.info(`WebDAV login failed for ${login} from ${ip}`);
      // Ralentit les essais de mots de passe en série
      await new Promise(resolve => setTimeout(resolve, 1000));
      return this.challenge(res);
    }

    this.failedLogins.delete(ip);
    this.sessions.set(key, { context, expires: Date.now() + AUTH_CACHE_TTL_MS });
    return { ...context, reqId: randomUUID(), method: req.method!, url: req.url! };
  }

  /** Connexion par l'adresse personnelle secrète (aucun mot de passe demandé). */
  private async authenticateToken(req: http.IncomingMessage, token: string): Promise<DriveExecutionContext> {
    const ip = req.socket.remoteAddress || "";
    const blocked = this.failedLogins.get(ip);
    if (blocked && blocked.count >= MAX_FAILED_PER_IP && blocked.until > Date.now()) {
      throw new HttpError(429);
    }

    const cached = this.tokenContexts.get(token);
    if (cached && cached.expires > Date.now() && this.tokens.findUser(token) === cached.context.user.id) {
      return { ...cached.context, reqId: randomUUID(), method: req.method!, url: req.url! };
    }

    const userId = this.tokens.findUser(token);
    const user = userId ? await globalResolver.services.users.get({ id: userId }) : null;
    const context = user && !user.deleted ? await this.buildContext(user) : null;
    if (!context) {
      const entry = this.failedLogins.get(ip) || { count: 0, until: 0 };
      entry.count = entry.until > Date.now() ? entry.count + 1 : 1;
      entry.until = Date.now() + 15 * 60 * 1000;
      this.failedLogins.set(ip, entry);
      await new Promise(resolve => setTimeout(resolve, 1000));
      throw new HttpError(404);
    }

    this.tokenContexts.set(token, { context, expires: Date.now() + AUTH_CACHE_TTL_MS });
    return { ...context, reqId: randomUUID(), method: req.method!, url: req.url! };
  }

  /** Même vérification que la page de connexion de rDrive (LDAP, sinon mot de passe local). */
  private async checkCredentials(email: string, password: string) {
    const user = await globalResolver.services.users.getByEmail(email);
    if (!user || user.deleted) return null;

    if (await ldapIntegration.isLDAPUser(email)) {
      if (!(await ldapIntegration.authenticateUserWithLDAP(email, password))) return null;
    } else {
      const [storedPassword, salt] = await globalResolver.services.users.getHashedPassword({
        id: user.id,
      });
      if (!storedPassword) return null;
      if (!(await this.passwordEncoder.isPasswordValid(storedPassword, password, salt))) {
        return null;
      }
    }

    return this.buildContext(user);
  }

  private async buildContext(user: any): Promise<DriveExecutionContext | null> {
    const companies = await globalResolver.services.users.getUserCompanies({ id: user.id });
    const companyId = companies[0]?.group_id;
    if (!companyId) return null;

    return {
      user: {
        id: user.id,
        email: user.email_canonical,
        identity_provider_id: user.identity_provider_id,
        server_request: false,
        application_id: null,
      },
      company: { id: companyId },
      transport: "http",
    } as DriveExecutionContext;
  }

  private challenge(res: http.ServerResponse): null {
    res.setHeader("WWW-Authenticate", 'Basic realm="rDrive", charset="UTF-8"');
    res.setHeader("Content-Length", "0");
    res.writeHead(401).end();
    return null;
  }

  // ------------------------------------------------------ chemins -> éléments

  private parsePath(url: string): string[] {
    const pathname = url.split("?")[0];
    const segments = pathname
      .split("/")
      .filter(Boolean)
      .map(segment => {
        try {
          return decodeURIComponent(segment);
        } catch {
          throw new HttpError(400);
        }
      });
    if (segments.some(s => s === ".." || s === "." || s.includes("/") || s.includes("\u0000"))) {
      throw new HttpError(400);
    }
    return segments;
  }

  private async listChildren(id: string, context: DriveExecutionContext): Promise<DriveFile[]> {
    const result = await globalResolver.services.documents.documents.browse(
      id,
      { company_id: context.company.id, pagination: { ...LIST_PAGINATION } } as any,
      context,
    );
    return (result?.children || []).filter(child => !child.is_in_trash);
  }

  /** Retrouve l'élément correspondant à un chemin, ou null s'il n'existe pas. */
  private async resolve(path: string[], context: DriveExecutionContext): Promise<Resource | null> {
    if (path.length === 0) return { kind: "server-root" };

    const root = ROOTS.find(r => r.name === path[0]);
    if (!root) return null;

    let current: Resource = {
      kind: "virtual",
      id: root.id(context.user.id),
      name: root.name,
      writable: root.writable,
    };

    for (const name of path.slice(1)) {
      const parentId = current.kind === "virtual" ? current.id : (current as any).item.id;
      if (current.kind === "item" && !current.item.is_directory) return null;
      const child = (await this.listChildren(parentId, context)).find(c => c.name === name);
      if (!child) return null;
      current = { kind: "item", item: child };
    }
    return current;
  }

  /** Dossier parent d'un chemin (doit exister et accepter l'écriture). */
  private async resolveParent(path: string[], context: DriveExecutionContext) {
    if (path.length < 2) throw new HttpError(403);
    const parent = await this.resolve(path.slice(0, -1), context);
    if (!parent) throw new HttpError(409);
    if (parent.kind === "item" && !parent.item.is_directory) throw new HttpError(409);
    if (parent.kind === "virtual" && !parent.writable) throw new HttpError(403);
    if (parent.kind === "server-root") throw new HttpError(403);
    return { parentId: parent.kind === "virtual" ? parent.id : parent.item.id };
  }

  // ------------------------------------------------------------- PROPFIND

  private async propfind(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string[],
    context: DriveExecutionContext,
  ) {
    await this.readBody(req, 64 * 1024); // le corps (liste de propriétés) est ignoré
    const resource = await this.resolve(path, context);
    if (!resource) throw new HttpError(404);

    const depth = req.headers.depth === "0" ? 0 : 1;
    const base = (req as any).davBase + "/" + path.map(encodeURIComponent).join("/");
    const responses = [this.propResponse(base, resource, true)];

    if (depth > 0) {
      const dirBase = base.endsWith("/") ? base : base + "/";
      if (resource.kind === "server-root") {
        for (const root of ROOTS) {
          responses.push(
            this.propResponse(dirBase + encodeURIComponent(root.name) + "/", {
              kind: "virtual",
              id: root.id(context.user.id),
              name: root.name,
              writable: root.writable,
            }),
          );
        }
      } else if (resource.kind === "virtual" || resource.item.is_directory) {
        const id = resource.kind === "virtual" ? resource.id : resource.item.id;
        const children = await this.listChildren(id, context);
        const seen = new Set<string>();
        for (const child of children) {
          // Deux éléments de même nom : seul le premier est accessible par chemin
          if (seen.has(child.name)) continue;
          seen.add(child.name);
          const href = dirBase + encodeURIComponent(child.name) + (child.is_directory ? "/" : "");
          responses.push(this.propResponse(href, { kind: "item", item: child }));
        }
      }
    }

    this.sendXml(
      res,
      207,
      `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${responses.join("")}</D:multistatus>`,
    );
  }

  private propResponse(href: string, resource: Resource, isRequested = false): string {
    const isDir = resource.kind !== "item" || resource.item.is_directory;
    if (isDir && isRequested && !href.endsWith("/")) href += "/";

    const props: string[] = [];
    const name =
      resource.kind === "server-root" ? "rDrive" : resource.kind === "virtual" ? resource.name : resource.item.name;
    props.push(`<D:displayname>${xmlEscape(name)}</D:displayname>`);
    props.push(isDir ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>");

    if (resource.kind === "item") {
      const item = resource.item;
      const modified = new Date(item.last_modified || item.added || Date.now());
      const created = new Date(item.added || item.last_modified || Date.now());
      props.push(`<D:getlastmodified>${modified.toUTCString()}</D:getlastmodified>`);
      props.push(`<D:creationdate>${created.toISOString()}</D:creationdate>`);
      if (!item.is_directory) {
        props.push(`<D:getcontentlength>${Number(item.size) || 0}</D:getcontentlength>`);
        const mime = item.last_version_cache?.file_metadata?.mime || "application/octet-stream";
        props.push(`<D:getcontenttype>${xmlEscape(mime)}</D:getcontenttype>`);
        const versionId = item.last_version_cache?.id || "";
        props.push(`<D:getetag>"${xmlEscape(`${item.id}-${versionId}`)}"</D:getetag>`);
      }
    } else {
      props.push(`<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>`);
    }
    props.push(
      "<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope>" +
        "<D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>",
    );

    return (
      `<D:response><D:href>${xmlEscape(href)}</D:href>` +
      `<D:propstat><D:prop>${props.join("")}</D:prop>` +
      `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
    );
  }

  /** Windows enregistre les dates et attributs via PROPPATCH : on répond OK sans rien stocker. */
  private async proppatch(req: http.IncomingMessage, res: http.ServerResponse, path: string[]) {
    const body = (await this.readBody(req, 256 * 1024)).toString("utf8");
    const propBlocks = body.match(/<(?:[\w-]+:)?prop>([\s\S]*?)<\/(?:[\w-]+:)?prop>/g) || [];
    const names = new Set<string>();
    for (const block of propBlocks) {
      for (const m of block.matchAll(/<([\w-]+:)?([\w-]+)[\s/>]/g)) {
        if (m[2] !== "prop") names.add(m[0].includes(":") ? m[2] : m[2]);
      }
    }
    const props = [...names].map(n => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join("");
    const href = (req as any).davBase + "/" + path.map(encodeURIComponent).join("/");
    this.sendXml(
      res,
      207,
      `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:"><D:response>` +
        `<D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>${props}</D:prop>` +
        `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
    );
  }

  // ------------------------------------------------------------ GET / HEAD

  private async get(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string[],
    context: DriveExecutionContext,
  ) {
    const resource = await this.resolve(path, context);
    if (!resource) throw new HttpError(404);
    if (resource.kind !== "item" || resource.item.is_directory) {
      // Ouvert dans un navigateur : petite page qui liste le dossier (pratique
      // pour vérifier ses identifiants avant de connecter le lecteur réseau).
      const body = await this.folderPage(req, path, resource, context);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Length", Buffer.byteLength(body));
      return void res.writeHead(200).end(req.method === "HEAD" ? undefined : body);
    }

    const item = resource.item;
    res.setHeader("Content-Type", item.last_version_cache?.file_metadata?.mime || "application/octet-stream");
    res.setHeader("Last-Modified", new Date(item.last_modified || Date.now()).toUTCString());
    res.setHeader("ETag", `"${item.id}-${item.last_version_cache?.id || ""}"`);

    if (req.method === "HEAD") {
      res.setHeader("Content-Length", Number(item.size) || 0);
      return void res.writeHead(200).end();
    }

    const result = await globalResolver.services.documents.documents.download(
      item.id,
      null,
      () => undefined,
      context,
    );
    if (!result.file) throw new HttpError(404);
    if (result.file.size) res.setHeader("Content-Length", result.file.size);
    res.writeHead(200);
    await pipeline(result.file.file, res);
  }

  private async folderPage(
    req: http.IncomingMessage,
    path: string[],
    resource: Resource,
    context: DriveExecutionContext,
  ) {
    const davBase: string = (req as any).davBase;
    const base = davBase + "/" + path.map(encodeURIComponent).join("/") + (path.length ? "/" : "");
    const entries: { name: string; dir: boolean; size?: number }[] =
      resource.kind === "server-root"
        ? ROOTS.map(r => ({ name: r.name, dir: true }))
        : (
            await this.listChildren(
              resource.kind === "virtual" ? resource.id : (resource as any).item.id,
              context,
            )
          ).map(c => ({ name: c.name, dir: c.is_directory, size: Number(c.size) || 0 }));
    const rows = entries
      .map(e => {
        const href = base + encodeURIComponent(e.name) + (e.dir ? "/" : "");
        const size = e.dir ? "" : `${(e.size! / 1e6).toFixed(1)} Mo`;
        return `<li>${e.dir ? "📁" : "📄"} <a href="${xmlEscape(href)}">${xmlEscape(e.name)}</a> <small>${size}</small></li>`;
      })
      .join("");
    const up = path.length
      ? `<p><a href="${xmlEscape(davBase + "/" + path.slice(0, -1).map(encodeURIComponent).join("/"))}">⬆ Dossier parent</a></p>`
      : "";
    // Connecté par mot de passe, à la racine : adresse personnelle du lecteur réseau
    let driveBox = "";
    if (!davBase && path.length === 0) {
      const host = String(req.headers.host || "").replace(/[^A-Za-z0-9.:\-\[\]]/g, "");
      const url = `http://${host}/${TOKEN_PREFIX}/${this.tokens.get(context.user.id)}/`;
      driveBox = `<div style="border:2px solid #7c5fff;border-radius:12px;padding:1rem 1.2rem;margin:1.2rem 0;background:#f6f3ff">
<h3 style="margin-top:0">Votre adresse de lecteur réseau</h3>
<input readonly value="${xmlEscape(url)}" onclick="this.select()" style="width:100%;font-size:1rem;padding:.5rem;box-sizing:border-box">
<p style="margin:.6rem 0 0"><b>Windows</b> : Ce PC → « Connecter un lecteur réseau » (ou « Ajouter un emplacement réseau ») → collez cette adresse. Aucun mot de passe ni réglage.<br>
<b>Mac</b> : Finder → Cmd+K → collez cette adresse.</p>
<p style="color:#a33;margin:.6rem 0 0">Cette adresse donne accès à vos fichiers sans mot de passe : ne la partagez pas.</p>
<form method="post" onsubmit="return confirm('L\\'ancienne adresse cessera de fonctionner sur tous vos appareils. Continuer ?')"><button style="margin-top:.6rem">Générer une nouvelle adresse (révoque l'ancienne)</button></form></div>`;
    }
    return `<!doctype html><meta charset="utf-8"><title>rDrive – ${xmlEscape(path.join("/") || "Lecteur réseau")}</title>
<body style="font-family:system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem">
<h2>rDrive – lecteur réseau</h2><p>Connecté : ${xmlEscape(context.user.email || "")}</p>
${driveBox}<p><b>/${xmlEscape(path.join("/"))}</b></p>${up}<ul style="line-height:1.8">${rows || "<li><i>Dossier vide</i></li>"}</ul></body>`;
  }

  // ------------------------------------------------------------------- PUT

  private async put(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string[],
    context: DriveExecutionContext,
  ) {
    const name = path[path.length - 1];
    const { parentId } = await this.resolveParent(path, context);
    const existing = await this.resolve(path, context);
    if (existing?.kind === "item" && existing.item.is_directory) throw new HttpError(405);

    const size = parseInt(String(req.headers["content-length"] || "0")) || 0;
    const mime = String(req.headers["content-type"] || "application/octet-stream");
    const file = await this.saveUpload(req, name, mime, size, context);

    if (existing?.kind === "item") {
      await globalResolver.services.documents.documents.createVersion(
        existing.item.id,
        { filename: name, file_metadata: { external_id: file.id } } as any,
        context,
      );
      res.setHeader("Content-Length", "0");
      return void res.writeHead(204).end();
    }

    await globalResolver.services.documents.documents.create(
      file,
      { name, parent_id: parentId, company_id: context.company.id, is_directory: false } as any,
      { filename: name } as any,
      context,
    );
    res.setHeader("Content-Length", "0");
    res.writeHead(201).end();
  }

  /** Enregistre le contenu reçu comme un fichier rDrive (chiffré, comme depuis l'interface). */
  private saveUpload(
    source: Readable,
    name: string,
    mime: string,
    size: number,
    context: DriveExecutionContext,
  ) {
    const stream = new PassThrough({ highWaterMark: 1024 * 1024 });
    source.pipe(stream);
    return globalResolver.services.files.save(
      null,
      stream,
      {
        filename: name,
        type: mime,
        totalSize: size,
        totalChunks: 1,
        chunkNumber: 1,
        waitForThumbnail: false,
        ignoreThumbnails: false,
      },
      context,
    );
  }

  // ----------------------------------------------------------------- MKCOL

  private async mkcol(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string[],
    context: DriveExecutionContext,
  ) {
    const body = await this.readBody(req, 1024);
    if (body.length > 0) throw new HttpError(415);
    const { parentId } = await this.resolveParent(path, context);
    if (await this.resolve(path, context)) throw new HttpError(405);

    await globalResolver.services.documents.documents.create(
      null,
      {
        name: path[path.length - 1],
        parent_id: parentId,
        company_id: context.company.id,
        is_directory: true,
      } as any,
      {} as any,
      context,
    );
    res.setHeader("Content-Length", "0");
    res.writeHead(201).end();
  }

  // ---------------------------------------------------------------- DELETE

  private async delete(res: http.ServerResponse, path: string[], context: DriveExecutionContext) {
    const resource = await this.resolve(path, context);
    if (!resource) throw new HttpError(404);
    if (resource.kind !== "item") throw new HttpError(403);
    // Passe par la corbeille de rDrive, comme depuis l'interface
    await globalResolver.services.documents.documents.delete(resource.item.id, null, context);
    res.setHeader("Content-Length", "0");
    res.writeHead(204).end();
  }

  // ----------------------------------------------------------- MOVE / COPY

  private async moveOrCopy(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string[],
    context: DriveExecutionContext,
    copy: boolean,
  ) {
    const source = await this.resolve(path, context);
    if (!source) throw new HttpError(404);
    if (source.kind !== "item") throw new HttpError(403);

    const destinationHeader = String(req.headers.destination || "");
    if (!destinationHeader) throw new HttpError(400);
    let destinationPath: string[];
    try {
      destinationPath = this.parsePath(new URL(destinationHeader, "http://localhost").pathname);
    } catch {
      throw new HttpError(400);
    }
    const davBase: string = (req as any).davBase;
    if (davBase) {
      // La destination doit rester dans le même espace (même jeton)
      const prefix = this.parsePath(davBase);
      if (destinationPath[0] !== prefix[0] || destinationPath[1] !== prefix[1]) throw new HttpError(403);
      destinationPath = destinationPath.slice(2);
    }

    const { parentId } = await this.resolveParent(destinationPath, context);
    const newName = destinationPath[destinationPath.length - 1];
    const overwrite = String(req.headers.overwrite || "T").toUpperCase() !== "F";

    const target = await this.resolve(destinationPath, context);
    if (target?.kind === "item" && target.item.id === source.item.id) {
      res.setHeader("Content-Length", "0");
      return void res.writeHead(204).end();
    }
    if (target) {
      if (!overwrite) throw new HttpError(412);
      if (target.kind !== "item") throw new HttpError(403);
      await globalResolver.services.documents.documents.delete(target.item.id, null, context);
    }

    if (copy) {
      await this.copyItem(source.item, parentId, newName, context);
    } else {
      await globalResolver.services.documents.documents.update(
        source.item.id,
        { parent_id: parentId, name: newName } as any,
        context,
      );
    }
    res.setHeader("Content-Length", "0");
    res.writeHead(target ? 204 : 201).end();
  }

  private async copyItem(
    item: DriveFile,
    parentId: string,
    name: string,
    context: DriveExecutionContext,
  ): Promise<void> {
    if (item.is_directory) {
      const folder = await globalResolver.services.documents.documents.create(
        null,
        { name, parent_id: parentId, company_id: context.company.id, is_directory: true } as any,
        {} as any,
        context,
      );
      for (const child of await this.listChildren(item.id, context)) {
        await this.copyItem(child, folder.id, child.name, context);
      }
      return;
    }

    const result = await globalResolver.services.documents.documents.download(
      item.id,
      null,
      () => undefined,
      context,
    );
    if (!result.file) throw new HttpError(404);
    const file = await this.saveUpload(
      result.file.file,
      name,
      result.file.mime || "application/octet-stream",
      Number(result.file.size) || 0,
      context,
    );
    await globalResolver.services.documents.documents.create(
      file,
      { name, parent_id: parentId, company_id: context.company.id, is_directory: false } as any,
      { filename: name } as any,
      context,
    );
  }

  // ------------------------------------------------------------ LOCK / UNLOCK

  /**
   * Verrous "de façade" : Windows et Office verrouillent un fichier avant de
   * l'écrire et refusent de continuer sans réponse valide. rDrive n'a pas de
   * notion de verrou : on en délivre un, sans bloquer les autres clients.
   */
  private async lock(req: http.IncomingMessage, res: http.ServerResponse, path: string[]) {
    await this.readBody(req, 64 * 1024);
    const key = path.join("/");
    const now = Date.now();
    for (const [k, l] of this.locks) if (l.expires < now) this.locks.delete(k);

    const timeoutSeconds = 3600;
    const existing = this.locks.get(key);
    const token = existing?.token || `opaquelocktoken:${randomUUID()}`;
    this.locks.set(key, { token, expires: now + timeoutSeconds * 1000 });

    const href = (req as any).davBase + "/" + path.map(encodeURIComponent).join("/");
    res.setHeader("Lock-Token", `<${token}>`);
    this.sendXml(
      res,
      200,
      `<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>` +
        `<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>` +
        `<D:depth>0</D:depth><D:timeout>Second-${timeoutSeconds}</D:timeout>` +
        `<D:locktoken><D:href>${token}</D:href></D:locktoken>` +
        `<D:lockroot><D:href>${xmlEscape(href)}</D:href></D:lockroot>` +
        `</D:activelock></D:lockdiscovery></D:prop>`,
    );
  }

  // --------------------------------------------------------------- utilitaires

  private readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          reject(new HttpError(413));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  private sendXml(res: http.ServerResponse, status: number, body: string) {
    res.setHeader("Content-Type", 'application/xml; charset="utf-8"');
    res.setHeader("Content-Length", Buffer.byteLength(body));
    res.writeHead(status).end(body);
  }

  private sendError(res: http.ServerResponse, error: any, req: http.IncomingMessage) {
    let status = error instanceof HttpError ? error.status : Number(error?.status) || 500;
    const message = String(error?.message || "");
    if (status === 500 && /access|permission|not have/i.test(message)) status = 403;
    if (status === 500 && /not found/i.test(message)) status = 404;
    if (status === 500 && /quota/i.test(message)) status = 507;
    if (status >= 500) logger.error(`WebDAV ${req.method} ${req.url}: ${message}`);
    if (res.headersSent) return void res.destroy();
    res.setHeader("Content-Length", "0");
    res.writeHead(status).end();
  }
}

function xmlEscape(value: string): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Jetons partagés entre le serveur WebDAV et l'API de rDrive (écran "Lecteur réseau"). */
export const webdavTokens = new TokenStore(TOKEN_FILE);
export const WEBDAV_PORT = parseInt(process.env.WEBDAV_PORT || "4100");
export const WEBDAV_TOKEN_PREFIX = TOKEN_PREFIX;

export function startWebDAVServer() {
  if (process.env.WEBDAV_ENABLED === "false") return;
  new WebDAVServer().start(WEBDAV_PORT);
}
