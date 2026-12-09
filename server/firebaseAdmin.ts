import fs from 'node:fs';
import path from 'node:path';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

interface FirebaseAppletConfig {
  projectId?: unknown;
  firestoreDatabaseId?: unknown;
}

let cachedConfig: { projectId: string; firestoreDatabaseId: string } | null = null;
let cachedDb: Firestore | null = null;

function readAppletConfig(): { projectId: string; firestoreDatabaseId: string } {
  if (cachedConfig) return cachedConfig;

  let fileProjectId = '';
  let fileDatabaseId = '';

  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseAppletConfig;
      if (typeof parsed.projectId === 'string') {
        fileProjectId = parsed.projectId.trim();
      }
      if (typeof parsed.firestoreDatabaseId === 'string') {
        fileDatabaseId = parsed.firestoreDatabaseId.trim();
      }
    }
  } catch {
    // Fallback to environment variables below
  }

  const envProjectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  const envDatabaseId = (process.env.FIRESTORE_DATABASE_ID || '').trim();

  const projectId = envProjectId || fileProjectId;
  const firestoreDatabaseId = envDatabaseId || fileDatabaseId;

  if (!projectId || projectId === 'remixed-project-id') {
    throw new Error(
      'Firebase Admin SDK requires a provisioned projectId in firebase-applet-config.json or FIREBASE_PROJECT_ID.'
    );
  }
  if (firestoreDatabaseId === 'remixed-firestore-database-id') {
    throw new Error(
      'Firebase Admin SDK cannot initialize with placeholder firestoreDatabaseId.'
    );
  }

  cachedConfig = { projectId, firestoreDatabaseId };
  return cachedConfig;
}

export function getAdminApp(): App {
  if (getApps().length > 0) {
    return getApp();
  }
  const { projectId } = readAppletConfig();
  return initializeApp({ projectId });
}

export function getAdminDb(): Firestore {
  if (cachedDb) return cachedDb;
  const app = getAdminApp();
  const { firestoreDatabaseId } = readAppletConfig();
  cachedDb =
    firestoreDatabaseId && firestoreDatabaseId !== '(default)'
      ? getFirestore(app, firestoreDatabaseId)
      : getFirestore(app);
  return cachedDb;
}

export function getAdminAuth(): Auth {
  return getAuth(getAdminApp());
}
