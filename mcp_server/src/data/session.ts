import { type App as AdminApp, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { type FirebaseApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInWithCustomToken } from 'firebase/auth';
import {
  connectFirestoreEmulator,
  doc,
  type DocumentReference,
  type Firestore,
  getDoc,
  getFirestore,
} from 'firebase/firestore/lite';

import type { Config } from '../config.ts';
import type { NotebookKind } from '../domain/models.ts';
import { NotFound } from '../domain/validation.ts';
import { FirestoreHouseholdStore } from './repository.ts';

/**
 * 利用者としての Firebase へのログイン（docs/features/202612_mcp_server.md の「方式」）。
 *
 * Admin SDK で利用者のカスタムトークンを作り、クライアント SDK でその利用者としてログインする。
 * Firestore へはクライアント SDK で読み書きするので、Firestore Rules がアプリと同じように効く。
 * Admin SDK はトークンの作成にだけ使い、データには触れない（サービスアカウントにも Firestore の権限を与えない）。
 */
export class FirebaseSession {
  readonly #config: Config;
  readonly #admin: AdminApp;
  readonly #app: FirebaseApp;
  readonly #db: Firestore;
  #signingIn: Promise<void> | undefined;

  constructor(config: Config) {
    this.#config = config;
    // Cloud Run ではサービスアカウントの権限で署名する（鍵ファイルを置かない）。
    // Emulator では FIREBASE_AUTH_EMULATOR_HOST により署名なしのトークンになる
    this.#admin = initializeAdminApp({ projectId: config.firebaseProjectId }, 'admin');
    this.#app = initializeApp(
      {
        apiKey: config.firebaseWebApiKey,
        projectId: config.firebaseProjectId,
        authDomain: `${config.firebaseProjectId}.firebaseapp.com`,
      },
      'client',
    );
    const auth = getAuth(this.#app);
    this.#db = getFirestore(this.#app);
    if (config.authEmulatorHost) {
      connectAuthEmulator(auth, `http://${config.authEmulatorHost}`, { disableWarnings: true });
    }
    if (config.firestoreEmulatorHost) {
      const [host, port] = config.firestoreEmulatorHost.split(':');
      connectFirestoreEmulator(this.#db, host ?? 'localhost', Number(port));
    }
  }

  /** [notebook] を読み書きするストア。ログインしていなければログインする。 */
  async store(notebook: NotebookKind): Promise<FirestoreHouseholdStore> {
    await this.#ensureSignedIn();
    return new FirestoreHouseholdStore(this.#db, await this.#notebookPath(notebook), this.#config.timeZone);
  }

  /**
   * ノートのパス（lib/data/repositories/firestore_shared/notebook_paths.dart と同じ）。
   * 共有ノートの pairId は、アプリと同じく非公開プロフィールの `sharedNote.ref` から読む（ペアが無ければ null）。
   */
  async #notebookPath(notebook: NotebookKind): Promise<string> {
    const uid = this.#config.uid;
    if (notebook === 'personal') return `personalNotes/${uid}`;
    const profile = await getDoc(doc(this.#db, 'privateProfiles', uid));
    const sharedNote = profile.get('sharedNote') as { ref?: DocumentReference } | null | undefined;
    if (!sharedNote?.ref) throw new NotFound('the user has no shared notebook (no pair)');
    return `sharedNotes/${sharedNote.ref.id}`;
  }

  async #ensureSignedIn(): Promise<void> {
    const auth = getAuth(this.#app);
    if (auth.currentUser?.uid === this.#config.uid) return;
    // 同時に来たリクエストで何度もログインしない
    this.#signingIn ??= (async () => {
      try {
        // 作るのは設定した利用者のトークンだけ
        const token = await getAdminAuth(this.#admin).createCustomToken(this.#config.uid);
        await signInWithCustomToken(auth, token);
      } finally {
        this.#signingIn = undefined;
      }
    })();
    await this.#signingIn;
  }
}
