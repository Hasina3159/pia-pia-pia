#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Serveur Claude de « Pia pia pia! » (docs/serveur-claude.md).
 *
 * Il tourne sur le téléphone (Termux) ou sur un PC et relie l'appli à Claude Code, déjà connecté
 * au compte de son propriétaire. Un seul fichier, aucune dépendance, Node 18 ou plus.
 *
 * - n'écoute que sur 127.0.0.1 : rien n'est joignable depuis le Wi-Fi ;
 * - chaque requête porte la clé d'appareil, créée au premier lancement ;
 * - Claude Code est lancé sans aucun outil : il écrit du texte, il ne touche à rien ;
 * - rien de la partie n'est écrit sur le disque ni dans le journal ; le jeton Claude reste chez Claude Code.
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CORPS_MAX = 128 * 1024;
const SORTIE_MAX = 1024 * 1024;
/** L'état de connexion se relit au plus toutes les minutes : lancer Claude Code coûte cher sur un téléphone. */
const FRAICHEUR_MS = 60_000;
const PAUSE_LIMITE_MS = 10 * 60_000;

/** La clé se recopie à la main : tirets, espaces et majuscules ne comptent pas. */
const nettoyer = (cle) => String(cle).toLowerCase().replace(/[^a-z0-9]/g, "");
const empreinte = (cle) => createHash("sha256").update(nettoyer(cle)).digest();
const estObjet = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

export function creerServeur(options) {
  const { cle, modele = "sonnet", effort = "low", dossier = process.cwd(), port = 0, delaiMs = 90_000, journal = () => {} } = options;
  const [programme, ...debut] = options.commande ?? ["claude"];
  if (nettoyer(cle).length < 8) throw new Error("Clé d'appareil trop courte.");
  const attendu = empreinte(cle);

  let connecte = false;
  let depuis = null;
  let verifieLe = 0;
  let verification = null;
  let limiteJusqua = 0;
  /** La demande en cours : une seule à la fois, la plus récente remplace l'ancienne. */
  let enCours = null;

  /** Lance Claude Code et rend ce qu'il a écrit. `signal` l'arrête. */
  function lancer(args, entree, delai, signal) {
    return new Promise((ok) => {
      let sortie = "";
      let fini = false;
      let enfant;
      const finir = (r) => {
        if (fini) return;
        fini = true;
        clearTimeout(minuteur);
        ok(r);
      };
      const arreter = (raison) => {
        enfant?.kill("SIGKILL");
        finir({ raison, sortie: "" });
      };
      const minuteur = setTimeout(() => arreter("delai"), delai);
      if (signal?.aborted) return arreter("annulee");
      try {
        // Jamais de shell : les textes de la partie ne sont que des données.
        enfant = spawn(programme, [...debut, ...args], { cwd: dossier, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      } catch {
        return finir({ raison: "absent", sortie: "" });
      }
      signal?.addEventListener("abort", () => arreter("annulee"), { once: true });
      enfant.on("error", () => finir({ raison: "absent", sortie: "" }));
      enfant.stdin.on("error", () => {});
      enfant.stdout.setEncoding("utf8");
      enfant.stdout.on("data", (m) => {
        sortie += m;
        if (sortie.length > SORTIE_MAX) arreter("echec");
      });
      enfant.on("close", () => finir({ raison: null, sortie }));
      enfant.stdin.end(entree);
    });
  }

  function verifier() {
    verification ??= lancer(["auth", "status"], "", 60_000).then((r) => {
      verification = null;
      const etat = lireJson(r.sortie);
      if (estObjet(etat) && typeof etat.loggedIn === "boolean") noter(etat.loggedIn);
      else if (r.raison === "absent") noter(false);
      verifieLe = Date.now();
    });
    return verification;
  }
  function noter(oui) {
    if (oui && !connecte) depuis = new Date().toISOString();
    connecte = oui;
  }

  function etatCourant() {
    if (limiteJusqua > Date.now()) return { etat: "limite-atteinte", surPlace: true };
    // L'adresse e-mail du compte n'est jamais renvoyée : l'appli n'en a pas besoin.
    return connecte ? { etat: "connecte", depuis, surPlace: true } : { etat: "deconnecte", surPlace: true };
  }

  async function generer(demande, signal) {
    const args = [
      "-p",
      "--model", modele,
      "--effort", effort,
      "--output-format", "json",
      "--json-schema", JSON.stringify(demande.schema),
      "--system-prompt", demande.consignes,
      "--tools", "",
      "--strict-mcp-config",
      "--setting-sources", "",
      "--disable-slash-commands",
      "--no-session-persistence",
    ];
    const debutMs = Date.now();
    const r = await lancer(args, JSON.stringify(demande.demande), delaiMs, signal);
    if (r.raison === "annulee") return { statut: 409, corps: { erreur: "annulee" } };
    if (r.raison === "delai") return { statut: 504, corps: { erreur: "delai" } };
    if (r.raison === "absent") return { statut: 503, corps: { erreur: "claude-absent", message: "Claude Code est introuvable." } };
    const lu = lireJson(r.sortie);
    if (!estObjet(lu) || lu.is_error) {
      const texte = estObjet(lu) ? String(lu.result ?? "") : "";
      const code = estObjet(lu) ? lu.api_error_status : null;
      if (code === 429 || /\blimit\b/i.test(texte)) {
        limiteJusqua = Date.now() + PAUSE_LIMITE_MS;
        return { statut: 429, corps: { erreur: "limite-atteinte" } };
      }
      if (code === 401 || /log ?in|authenticat/i.test(texte)) {
        noter(false);
        return { statut: 503, corps: { erreur: "deconnecte" } };
      }
      return { statut: 502, corps: { erreur: "echec" } };
    }
    const resultat = lu.structured_output ?? lireJson(String(lu.result ?? ""));
    if (!estObjet(resultat)) return { statut: 502, corps: { erreur: "echec" } };
    noter(true);
    limiteJusqua = 0;
    return { statut: 200, corps: { resultat, dureeMs: Date.now() - debutMs } };
  }

  const serveur = createServer(async (req, res) => {
    const envoyer = (statut, corps) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(statut, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(corps));
    };
    // La version web de l'appli vient d'une autre adresse ; c'est la clé qui protège.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();

    const route = `${req.method} ${(req.url ?? "/").split("?")[0]}`;
    if (route === "GET /sante") return envoyer(200, { service: "partygame-serveur", version: 1 });

    const donnee = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (!timingSafeEqual(empreinte(donnee), attendu)) return envoyer(401, { erreur: "cle-invalide" });

    try {
      switch (route) {
        case "GET /claude/connexion":
          if (!connecte) await Promise.race([verifier(), new Promise((ok) => setTimeout(ok, 6000).unref())]);
          else if (Date.now() - verifieLe > FRAICHEUR_MS) void verifier();
          return envoyer(200, etatCourant());
        // Claude Code est déjà connecté sur cet appareil : l'appli ne connecte ni ne déconnecte rien.
        case "POST /claude/connexion":
        case "DELETE /claude/connexion":
          return envoyer(409, { erreur: "sur-place", message: "La connexion se fait dans Claude Code, sur l'appareil du serveur." });
        case "POST /claude/generation": {
          const demande = await lireCorps(req);
          if (!demandeValide(demande)) return envoyer(400, { erreur: "demande-invalide" });
          if (limiteJusqua > Date.now()) return envoyer(429, { erreur: "limite-atteinte" });
          enCours?.abort();
          const moi = (enCours = new AbortController());
          // L'appli n'attend plus : inutile de dépenser l'abonnement.
          res.on("close", () => moi.abort());
          const r = await generer(demande, moi.signal);
          if (enCours === moi) enCours = null;
          journal(r.statut === 200 ? `Cartes prêtes en ${(r.corps.dureeMs / 1000).toFixed(1)} s.` : `Pas de cartes (${r.corps.erreur}).`);
          return envoyer(r.statut, r.corps);
        }
        default:
          return envoyer(404, { erreur: "introuvable" });
      }
    } catch {
      envoyer(400, { erreur: "demande-invalide" });
    }
  });

  return new Promise((ok, ko) => {
    serveur.once("error", ko);
    serveur.listen(port, "127.0.0.1", async () => {
      await verifier();
      ok({
        url: `http://127.0.0.1:${serveur.address().port}`,
        connecte,
        arreter: () => {
          enCours?.abort();
          return new Promise((fin) => {
            serveur.close(() => fin());
            serveur.closeAllConnections?.();
          });
        },
      });
    });
  });
}

function demandeValide(d) {
  return estObjet(d) && typeof d.consignes === "string" && d.consignes.length > 0 && d.consignes.length <= 20_000 && estObjet(d.demande) && estObjet(d.schema);
}

function lireJson(texte) {
  try {
    return JSON.parse(texte);
  } catch {
    return null;
  }
}

async function lireCorps(req) {
  const morceaux = [];
  let taille = 0;
  for await (const m of req) {
    taille += m.length;
    if (taille > CORPS_MAX) throw new Error("trop gros");
    morceaux.push(m);
  }
  return JSON.parse(Buffer.concat(morceaux).toString("utf8"));
}

// --- Lancement ---

/** La clé d'appareil : créée une fois, gardée dans un fichier lisible par toi seul. */
function cleDuDossier(dossier) {
  const fichier = join(dossier, "cle");
  if (existsSync(fichier)) return readFileSync(fichier, "utf8").trim();
  const lettres = "abcdefghjkmnpqrstuvwxyz23456789";
  // Le reste d'une division par 31 favorise à peine quelques lettres : sans importance pour 60 bits.
  const brut = Array.from(randomBytes(12), (o) => lettres[o % lettres.length]).join("");
  const cle = brut.match(/.{4}/g).join("-");
  writeFileSync(fichier, `${cle}\n`, { mode: 0o600 });
  return cle;
}

async function principal() {
  const dossier = process.env.PIA_DOSSIER ?? join(homedir(), ".pia-pia-pia");
  const vide = join(dossier, "vide");
  mkdirSync(vide, { recursive: true, mode: 0o700 });
  const cle = process.env.CLE_APPAREIL ?? cleDuDossier(dossier);
  const port = Number(process.env.PORT ?? 3200);
  // L'installeur officiel pose Claude Code ici, sans toujours l'ajouter au PATH.
  const local = join(homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
  const dire = (l) => console.log(l);
  dire("Pia pia pia! : je réveille Claude…");
  const s = await creerServeur({
    cle,
    port,
    dossier: vide,
    commande: [process.env.CLAUDE ?? (existsSync(local) ? local : "claude")],
    modele: process.env.MODELE ?? "sonnet",
    journal: (l) => dire(`${new Date().toTimeString().slice(0, 5)}  ${l}`),
  });
  dire(`
  Adresse du serveur : http://localhost:${port}
  Clé d'appareil     : ${cle}

  ${s.connecte ? "Claude est connecté. Laisse cette fenêtre ouverte et va jouer." : "Claude n'est pas connecté : lance « claude » une fois, connecte-toi, puis recommence."}
  Pour arrêter : Ctrl + C.
`);
  const fin = () => void s.arreter().then(() => process.exit(0));
  process.on("SIGINT", fin);
  process.on("SIGTERM", fin);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  principal().catch((e) => {
    console.error(e?.code === "EADDRINUSE" ? "Le serveur tourne déjà (port occupé)." : `Impossible de démarrer : ${e?.message ?? e}`);
    process.exit(1);
  });
}
