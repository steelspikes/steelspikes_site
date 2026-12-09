import { createClient, type Client, type InStatement, type InValue } from '@libsql/client';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { SECTION_DEFAULTS } from '@/app/lib/sectionTexts';

export interface DBAlbum {
  id: number;
  title: string;
  imageUrl: string;
  genres: string; // stored as JSON string array e.g. ["Synthwave", "Ambient"]
  releaseDate: string;
  spotifyUrl: string;
  bandcampUrl: string;
  createdAt: string;
}

export interface DBProfile {
  id: number;
  name: string;
  role: string;
  heroSubtitle: string;
  avatarUrl: string;
  cvUrl: string;
  musicIntro: string;
  socialLinks: string; // JSON string
}

// ── Connection ───────────────────────────────────────────────────────
// Production (Vercel): Turso, configured through environment variables
//   TURSO_DATABASE_URL  e.g. libsql://<db>-<org>.turso.io
//   TURSO_AUTH_TOKEN    token from `turso db tokens create <db>`
// Local dev without those variables: falls back to the local file data/disks.db.
function createDbClient(): Client {
  const url = process.env.TURSO_DATABASE_URL;
  if (url) return createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });

  if (process.env.VERCEL) {
    throw new Error('TURSO_DATABASE_URL is not set. Add it (and TURSO_AUTH_TOKEN) in the Vercel project settings.');
  }
  fs.mkdirSync('data', { recursive: true });
  return createClient({ url: 'file:data/disks.db' });
}

// Reuse one client across hot reloads / invocations of the same instance.
const g = globalThis as unknown as { __dbClient?: Client; __dbReady?: Promise<void> };
const client = (): Client => (g.__dbClient ??= createDbClient());

type Row = Record<string, unknown>;
const toObjects = (r: { columns: string[]; rows: ArrayLike<unknown>[] }): Row[] =>
  r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));

async function exec(sql: string, args: InValue[] = []) {
  await ready();
  return client().execute({ sql, args });
}
async function all<T>(sql: string, args: InValue[] = []): Promise<T[]> {
  return toObjects(await exec(sql, args)) as T[];
}
async function get<T>(sql: string, args: InValue[] = []): Promise<T> {
  return (await all<T>(sql, args))[0];
}
/** Runs several statements atomically (one write transaction). */
async function transaction(stmts: InStatement[]) {
  await ready();
  if (stmts.length) await client().batch(stmts, 'write');
}

/** Creates the schema, runs migrations and seeds defaults. Runs once per server instance. */
function ready(): Promise<void> {
  g.__dbReady ??= initialize().catch((err) => {
    g.__dbReady = undefined; // retry on the next request
    throw err;
  });
  return g.__dbReady;
}

async function initialize(): Promise<void> {
  const db = client();
  const one = async <T>(sql: string, args: InValue[] = []) =>
    toObjects(await db.execute({ sql, args }))[0] as T | undefined;

  // Was the skill_groups table already there? (seed defaults only on first creation)
  const skillGroupsExisted = !!(await one(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skill_groups'"
  ));

  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS albums (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      imageUrl TEXT NOT NULL,
      genres TEXT NOT NULL,
      releaseDate TEXT NOT NULL,
      platformUrl TEXT DEFAULT '',
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      heroSubtitle TEXT NOT NULL,
      avatarUrl TEXT DEFAULT '',
      cvUrl TEXT DEFAULT '',
      musicIntro TEXT DEFAULT '',
      socialLinks TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS experience (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL,
      company TEXT NOT NULL,
      startDate TEXT NOT NULL,
      endDate TEXT NOT NULL DEFAULT '',
      current INTEGER NOT NULL DEFAULT 0,
      modality TEXT NOT NULL DEFAULT 'On-site',
      description TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS education (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      degree TEXT NOT NULL,
      institution TEXT NOT NULL,
      startDate TEXT NOT NULL,
      endDate TEXT NOT NULL DEFAULT '',
      current INTEGER NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS certifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      issuer TEXT NOT NULL,
      issueDate TEXT NOT NULL,
      expirationDate TEXT NOT NULL DEFAULT '',
      credentialUrl TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS skill_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      icon TEXT NOT NULL DEFAULT 'Server',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      skills TEXT NOT NULL DEFAULT '[]',
      position INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      githubUrl TEXT NOT NULL DEFAULT '',
      liveUrl TEXT NOT NULL DEFAULT '',
      imageUrl TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS section_texts (
      key TEXT PRIMARY KEY,
      subtitle TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS admin (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      passwordHash TEXT NOT NULL,
      tokenSecret TEXT NOT NULL,
      tokenVersion INTEGER NOT NULL DEFAULT 1
    );
  `);

  // Seed default admin (password "admin") if empty. Change it from the admin dashboard.
  // INSERT OR IGNORE: safe if two cold starts race on a fresh database.
  await db.execute({
    sql: 'INSERT OR IGNORE INTO admin (id, passwordHash, tokenSecret) VALUES (1, ?, ?)',
    args: [bcrypt.hashSync('admin', 10), crypto.randomBytes(32).toString('hex')],
  });

  // Migration: one link per platform (replaces the single legacy `platformUrl`)
  const albumCols = toObjects(await db.execute("SELECT name FROM pragma_table_info('albums')")).map(
    (c) => c.name as string
  );
  if (!albumCols.includes('spotifyUrl')) {
    await db.batch(
      [
        "ALTER TABLE albums ADD COLUMN spotifyUrl TEXT DEFAULT ''",
        "ALTER TABLE albums ADD COLUMN bandcampUrl TEXT DEFAULT ''",
        "UPDATE albums SET spotifyUrl = platformUrl WHERE platformUrl LIKE '%spotify.com%'",
        "UPDATE albums SET bandcampUrl = platformUrl WHERE platformUrl LIKE '%bandcamp.com%'",
      ],
      'write'
    );
  }

  // Seed default albums if empty
  const albumCount = await one<{ count: number }>('SELECT COUNT(*) as count FROM albums');
  if (!albumCount?.count) {
    const sql = 'INSERT INTO albums (title, imageUrl, genres, releaseDate, spotifyUrl) VALUES (?, ?, ?, ?, ?)';
    const seeds: [string, string, string[], string][] = [
      ['Latency', 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=500&auto=format&fit=crop&q=80', ['Synthwave', 'Ambient'], '2024-01-01'],
      ['Zero Confirmation', 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=500&auto=format&fit=crop&q=80', ['Techno', 'Industrial'], '2023-01-01'],
      ['Mainnet Drift', 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=500&auto=format&fit=crop&q=80', ['Lo-Fi', 'Chillwave'], '2023-01-01'],
      ['Genesis Block', 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500&auto=format&fit=crop&q=80', ['Progressive', 'Ambient'], '2022-01-01'],
    ];
    await db.batch(
      seeds.map(([title, imageUrl, genres, releaseDate]) => ({
        sql,
        args: [title, imageUrl, JSON.stringify(genres), releaseDate, 'https://open.spotify.com'],
      })),
      'write'
    );
  }

  // Migration: releaseDate is stored as ISO YYYY-MM-DD (sortable). Convert legacy free-text values.
  {
    const rows = toObjects(
      await db.execute("SELECT id, releaseDate FROM albums WHERE releaseDate NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'")
    ) as { id: number; releaseDate: string }[];
    const pad = (n: number) => String(n).padStart(2, '0');
    const updates: InStatement[] = [];
    for (const { id, releaseDate } of rows) {
      const v = (releaseDate || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) continue;
      let iso: string | null = null;
      if (/^\d{4}$/.test(v)) iso = `${v}-01-01`;
      else {
        const d = new Date(v);
        if (!isNaN(d.getTime())) iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      }
      if (iso) updates.push({ sql: 'UPDATE albums SET releaseDate = ? WHERE id = ?', args: [iso, id] });
    }
    if (updates.length) await db.batch(updates, 'write');
  }

  // Seed default profile if empty
  await db.execute({
    sql: `INSERT OR IGNORE INTO profile (id, name, role, heroSubtitle, avatarUrl, cvUrl, musicIntro, socialLinks)
          VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      'Your Name',
      'Software Engineer & Sound Explorer',
      'I build robust backend systems and blockchain protocols that scale. Outside of code, I produce electronic music as a way of thinking about systems from another frequency.',
      '',
      '/cv.pdf',
      'Music is the other language I use to think about systems. Every album is an experiment in sonic architecture — patterns, rhythm, tension and resolution.',
      JSON.stringify({
        linkedin: 'https://linkedin.com',
        github: 'https://github.com',
        facebook: 'https://facebook.com',
        instagram: 'https://instagram.com',
        youtube: 'https://youtube.com',
        bandcamp: 'https://bandcamp.com',
        spotify: 'https://open.spotify.com',
        email: 'you@email.com',
      }),
    ],
  });

  // Seed default skill groups only when the table was just created
  if (!skillGroupsExisted) {
    const defaults: [string, string, string, string[]][] = [
      ['Server', 'Backend Development', 'I design and build robust, scalable, high-performance APIs.', ['Node.js', 'Go', 'Python', 'PostgreSQL', 'Redis', 'REST', 'gRPC']],
      ['Link2', 'Blockchain / Web3', 'Smart contracts, DeFi protocols and decentralized architectures.', ['Solidity', 'Ethereum', 'Hardhat', 'ethers.js', 'IPFS', 'EVM']],
      ['Layers', 'Systems Architecture', 'Design of distributed, event-driven systems and microservices.', ['Microservices', 'Kafka', 'RabbitMQ', 'DDD', 'CQRS', 'Event Sourcing']],
      ['Terminal', 'Tools / DevOps', 'Infrastructure as code, CI/CD and container orchestration.', ['Docker', 'Kubernetes', 'GitHub Actions', 'Terraform', 'AWS', 'Linux']],
    ];
    await db.batch(
      defaults.map(([icon, title, description, skills], i) => ({
        sql: 'INSERT INTO skill_groups (icon, title, description, skills, position) VALUES (?, ?, ?, ?, ?)',
        args: [icon, title, description, JSON.stringify(skills), i],
      })),
      'write'
    );
  }
}

// ── Albums ───────────────────────────────────────────────────────────
export interface AlbumInput {
  title: string;
  imageUrl: string;
  genres: string[];
  releaseDate: string;
  spotifyUrl?: string;
  bandcampUrl?: string;
}

const getAlbum = (id: number) => get<DBAlbum>('SELECT * FROM albums WHERE id = ?', [id]);

export function getAllAlbums(): Promise<DBAlbum[]> {
  return all<DBAlbum>('SELECT * FROM albums ORDER BY releaseDate DESC, id DESC');
}

export async function insertAlbum(data: AlbumInput): Promise<DBAlbum> {
  const r = await exec(
    'INSERT INTO albums (title, imageUrl, genres, releaseDate, spotifyUrl, bandcampUrl) VALUES (?, ?, ?, ?, ?, ?)',
    [data.title, data.imageUrl, JSON.stringify(data.genres), data.releaseDate, data.spotifyUrl || '', data.bandcampUrl || '']
  );
  return getAlbum(Number(r.lastInsertRowid));
}

export async function deleteAlbum(id: number): Promise<void> {
  await exec('DELETE FROM albums WHERE id = ?', [id]);
}

export async function updateAlbum(id: number, data: AlbumInput): Promise<DBAlbum> {
  await exec(
    'UPDATE albums SET title = ?, imageUrl = ?, genres = ?, releaseDate = ?, spotifyUrl = ?, bandcampUrl = ? WHERE id = ?',
    [data.title, data.imageUrl, JSON.stringify(data.genres), data.releaseDate, data.spotifyUrl || '', data.bandcampUrl || '', id]
  );
  return getAlbum(id);
}

// ── Profile ──────────────────────────────────────────────────────────
export function getProfile(): Promise<DBProfile> {
  return get<DBProfile>('SELECT * FROM profile WHERE id = 1');
}

export async function updateProfile(data: {
  name: string;
  role: string;
  heroSubtitle: string;
  avatarUrl?: string;
  cvUrl?: string;
  musicIntro?: string;
  socialLinks: Record<string, string>;
}): Promise<DBProfile> {
  await exec(
    'UPDATE profile SET name = ?, role = ?, heroSubtitle = ?, avatarUrl = ?, cvUrl = ?, musicIntro = ?, socialLinks = ? WHERE id = 1',
    [
      data.name,
      data.role,
      data.heroSubtitle,
      data.avatarUrl || '',
      data.cvUrl || '',
      data.musicIntro || '',
      JSON.stringify(data.socialLinks),
    ]
  );
  return getProfile();
}

// ── Admin ────────────────────────────────────────────────────────────
export interface DBAdmin {
  passwordHash: string;
  tokenSecret: string;
  tokenVersion: number;
}

export function getAdmin(): Promise<DBAdmin> {
  return get<DBAdmin>('SELECT passwordHash, tokenSecret, tokenVersion FROM admin WHERE id = 1');
}

/** Stores a new password hash, rotates the token secret and bumps the version (invalidates every existing session). */
export async function setAdminPassword(newPassword: string): Promise<void> {
  await exec('UPDATE admin SET passwordHash = ?, tokenSecret = ?, tokenVersion = tokenVersion + 1 WHERE id = 1', [
    bcrypt.hashSync(newPassword, 10),
    crypto.randomBytes(32).toString('hex'),
  ]);
}

// ── Experience ───────────────────────────────────────────────────────
export interface DBExperience {
  id: number;
  role: string;
  company: string;
  startDate: string; // YYYY-MM
  endDate: string; // YYYY-MM, '' when current
  current: number; // 0 | 1
  modality: string;
  description: string;
}

export type ExperienceInput = Omit<DBExperience, 'id'>;

const getExperience = (id: number) => get<DBExperience>('SELECT * FROM experience WHERE id = ?', [id]);

export function getAllExperience(): Promise<DBExperience[]> {
  return all<DBExperience>('SELECT * FROM experience ORDER BY startDate DESC, id DESC');
}

export async function insertExperience(d: ExperienceInput): Promise<DBExperience> {
  const r = await exec(
    'INSERT INTO experience (role, company, startDate, endDate, current, modality, description) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [d.role, d.company, d.startDate, d.endDate, d.current, d.modality, d.description]
  );
  return getExperience(Number(r.lastInsertRowid));
}

export async function updateExperience(id: number, d: ExperienceInput): Promise<DBExperience> {
  await exec(
    'UPDATE experience SET role = ?, company = ?, startDate = ?, endDate = ?, current = ?, modality = ?, description = ? WHERE id = ?',
    [d.role, d.company, d.startDate, d.endDate, d.current, d.modality, d.description, id]
  );
  return getExperience(id);
}

export async function deleteExperience(id: number): Promise<void> {
  await exec('DELETE FROM experience WHERE id = ?', [id]);
}

// ── Education ────────────────────────────────────────────────────────
export interface DBEducation {
  id: number;
  degree: string;
  institution: string;
  startDate: string; // YYYY-MM
  endDate: string; // YYYY-MM, '' when in progress
  current: number; // 0 | 1
  description: string;
}
export type EducationInput = Omit<DBEducation, 'id'>;

const getEducation = (id: number) => get<DBEducation>('SELECT * FROM education WHERE id = ?', [id]);

export function getAllEducation(): Promise<DBEducation[]> {
  return all<DBEducation>('SELECT * FROM education ORDER BY startDate DESC, id DESC');
}

export async function insertEducation(d: EducationInput): Promise<DBEducation> {
  const r = await exec(
    'INSERT INTO education (degree, institution, startDate, endDate, current, description) VALUES (?, ?, ?, ?, ?, ?)',
    [d.degree, d.institution, d.startDate, d.endDate, d.current, d.description]
  );
  return getEducation(Number(r.lastInsertRowid));
}

export async function updateEducation(id: number, d: EducationInput): Promise<DBEducation> {
  await exec(
    'UPDATE education SET degree = ?, institution = ?, startDate = ?, endDate = ?, current = ?, description = ? WHERE id = ?',
    [d.degree, d.institution, d.startDate, d.endDate, d.current, d.description, id]
  );
  return getEducation(id);
}

export async function deleteEducation(id: number): Promise<void> {
  await exec('DELETE FROM education WHERE id = ?', [id]);
}

// ── Certifications ───────────────────────────────────────────────────
export interface DBCertification {
  id: number;
  name: string;
  issuer: string;
  issueDate: string; // YYYY-MM
  expirationDate: string; // YYYY-MM, '' when it does not expire
  credentialUrl: string;
}
export type CertificationInput = Omit<DBCertification, 'id'>;

const getCertification = (id: number) => get<DBCertification>('SELECT * FROM certifications WHERE id = ?', [id]);

export function getAllCertifications(): Promise<DBCertification[]> {
  return all<DBCertification>('SELECT * FROM certifications ORDER BY issueDate DESC, id DESC');
}

export async function insertCertification(d: CertificationInput): Promise<DBCertification> {
  const r = await exec(
    'INSERT INTO certifications (name, issuer, issueDate, expirationDate, credentialUrl) VALUES (?, ?, ?, ?, ?)',
    [d.name, d.issuer, d.issueDate, d.expirationDate, d.credentialUrl]
  );
  return getCertification(Number(r.lastInsertRowid));
}

export async function updateCertification(id: number, d: CertificationInput): Promise<DBCertification> {
  await exec(
    'UPDATE certifications SET name = ?, issuer = ?, issueDate = ?, expirationDate = ?, credentialUrl = ? WHERE id = ?',
    [d.name, d.issuer, d.issueDate, d.expirationDate, d.credentialUrl, id]
  );
  return getCertification(id);
}

export async function deleteCertification(id: number): Promise<void> {
  await exec('DELETE FROM certifications WHERE id = ?', [id]);
}

// ── Skill groups ─────────────────────────────────────────────────────
export interface DBSkillGroup {
  id: number;
  icon: string;
  title: string;
  description: string;
  skills: string; // JSON string array
  position: number;
}
export interface SkillGroupInput {
  icon: string;
  title: string;
  description: string;
  skills: string[];
}

const getSkillGroup = (id: number) => get<DBSkillGroup>('SELECT * FROM skill_groups WHERE id = ?', [id]);

export function getAllSkillGroups(): Promise<DBSkillGroup[]> {
  return all<DBSkillGroup>('SELECT * FROM skill_groups ORDER BY position ASC, id ASC');
}

export async function insertSkillGroup(d: SkillGroupInput): Promise<DBSkillGroup> {
  const r = await exec(
    `INSERT INTO skill_groups (icon, title, description, skills, position)
     VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM skill_groups))`,
    [d.icon, d.title, d.description, JSON.stringify(d.skills)]
  );
  return getSkillGroup(Number(r.lastInsertRowid));
}

export async function updateSkillGroup(id: number, d: SkillGroupInput): Promise<DBSkillGroup> {
  await exec('UPDATE skill_groups SET icon = ?, title = ?, description = ?, skills = ? WHERE id = ?', [
    d.icon,
    d.title,
    d.description,
    JSON.stringify(d.skills),
    id,
  ]);
  return getSkillGroup(id);
}

export async function deleteSkillGroup(id: number): Promise<void> {
  await exec('DELETE FROM skill_groups WHERE id = ?', [id]);
}

/** Sets position = index of the id in the given array. */
export function reorderSkillGroups(ids: number[]): Promise<void> {
  return transaction(ids.map((id, i) => ({ sql: 'UPDATE skill_groups SET position = ? WHERE id = ?', args: [i, id] })));
}

// ── Projects ─────────────────────────────────────────────────────────
export interface DBProject {
  id: number;
  title: string;
  description: string;
  tags: string; // JSON string array
  githubUrl: string;
  liveUrl: string;
  imageUrl: string;
  position: number;
}
export interface ProjectInput {
  title: string;
  description: string;
  tags: string[];
  githubUrl: string;
  liveUrl: string;
  imageUrl: string;
}

const getProject = (id: number) => get<DBProject>('SELECT * FROM projects WHERE id = ?', [id]);

export function getAllProjects(): Promise<DBProject[]> {
  return all<DBProject>('SELECT * FROM projects ORDER BY position ASC, id ASC');
}

export async function insertProject(d: ProjectInput): Promise<DBProject> {
  const r = await exec(
    `INSERT INTO projects (title, description, tags, githubUrl, liveUrl, imageUrl, position)
     VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM projects))`,
    [d.title, d.description, JSON.stringify(d.tags), d.githubUrl, d.liveUrl, d.imageUrl]
  );
  return getProject(Number(r.lastInsertRowid));
}

export async function updateProject(id: number, d: ProjectInput): Promise<DBProject> {
  await exec(
    'UPDATE projects SET title = ?, description = ?, tags = ?, githubUrl = ?, liveUrl = ?, imageUrl = ? WHERE id = ?',
    [d.title, d.description, JSON.stringify(d.tags), d.githubUrl, d.liveUrl, d.imageUrl, id]
  );
  return getProject(id);
}

export async function deleteProject(id: number): Promise<void> {
  await exec('DELETE FROM projects WHERE id = ?', [id]);
}

export function reorderProjects(ids: number[]): Promise<void> {
  return transaction(ids.map((id, i) => ({ sql: 'UPDATE projects SET position = ? WHERE id = ?', args: [i, id] })));
}

// ── Section subtexts ─────────────────────────────────────────────────
/** Stored overrides on top of the built-in defaults (an empty stored value = intentionally hidden). */
export async function getSectionTexts(): Promise<Record<string, string>> {
  const rows = await all<{ key: string; subtitle: string }>('SELECT key, subtitle FROM section_texts');
  const texts: Record<string, string> = { ...SECTION_DEFAULTS };
  for (const r of rows) texts[r.key] = r.subtitle;
  return texts;
}

export function saveSectionTexts(texts: Record<string, string>): Promise<void> {
  return transaction(
    Object.entries(texts).map(([key, subtitle]) => ({
      sql: 'INSERT INTO section_texts (key, subtitle) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET subtitle = excluded.subtitle',
      args: [key, subtitle],
    }))
  );
}
