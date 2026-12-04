import { access, mkdir, opendir, readFile, readdir, realpath, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod/v4';
import { writeFileAtomic } from '../../shared/utils/atomic-file.js';
import { projectIdForCanonicalDirectory } from '../config/global/projectRegistry.js';
import { createLogger } from '../../shared/utils/debug.js';
import { InvalidInquiryFileReports } from './inquiry-files.js';
import { withInquiryLock } from './inquiry-lock.js';
import { createInquiry, answerInquiry, withdrawInquiry } from './inquiry.js';
import { StandaloneInquirySchema, type GoalAnswerInput, type GoalQuestion, type GoalQuestionInput } from './schema.js';

export type InquiryOwner =
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'repository'; readonly repositoryDirectory: string };

const INQUIRIES_DIRECTORY = 'inquiries';
const ORIGIN_INDEX_FILE = 'inquiry-origin-index.json';
const IdSchema = z.uuid();

/**
 * 登録元索引。限定読者はこの索引に載る ID の本文だけを開く。
 * 索引の無い移行前の記録は、登録元を証明できないので限定読者からは見えない。
 */
const OriginIndexEntrySchema = z.object({
  originRepository: z.string().min(1),
  recordedAt: z.iso.datetime(),
}).strict();
const OriginIndexSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.uuid(), OriginIndexEntrySchema),
}).strict();
type OriginIndex = z.infer<typeof OriginIndexSchema>;

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

const log = createLogger('standalone-inquiries');
/** 応答へ載せない一覧では、読めないファイルをプロセスの中で 1 回だけログに残す。 */
const loggedInvalidFiles = new InvalidInquiryFileReports((error) => log.warn(error.message));

export class StandaloneInquiryStore {
  /** 一覧は、読めない 1 件を invalidFiles へ知らせて飛ばす。ID を指定した読み書きは、その 1 件のエラーを返す。 */
  constructor(private readonly configDirectory: string, private readonly owner: InquiryOwner,
    private readonly invalidFiles: InvalidInquiryFileReports = loggedInvalidFiles) {}

  async create(input: GoalQuestionInput, originRepository?: string): Promise<GoalQuestion> {
    return withInquiryLock(this.configDirectory, async () => {
      const question = StandaloneInquirySchema.parse(createInquiry(input));
      const directory = await this.directory();
      const path = join(directory, `${question.id}.json`);
      await this.assertUnusedId(path);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      this.write(path, question);
      if (originRepository !== undefined) {
        try {
          await this.recordOrigin(originRepository, question.id);
        } catch (error) {
          await unlink(path).catch((cleanupError) => {
            if (!isMissing(cleanupError)) log.warn(`Failed to roll back inquiry body ${path}: ${String(cleanupError)}`);
          });
          throw error;
        }
      }
      return question;
    });
  }

  async list(): Promise<GoalQuestion[]> {
    const directory = await this.directory();
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const questions: GoalQuestion[] = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const question = await this.readListed(directory, entry.name);
      if (question !== undefined) questions.push(question);
    }
    return questions;
  }

  async listPending(): Promise<GoalQuestion[]> {
    const directory = await this.directory();
    let entries;
    try { entries = await opendir(directory); }
    catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const questions: GoalQuestion[] = [];
    for await (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const question = await this.readListed(directory, entry.name);
      if (question?.status === 'pending') questions.push(question);
    }
    return questions;
  }

  async *iteratePending(): AsyncGenerator<GoalQuestion> {
    const directory = await this.directory();
    let entries;
    try { entries = await opendir(directory); }
    catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for await (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const question = await this.readListed(directory, entry.name);
      if (question?.status === 'pending' && question.recipient === 'human') yield question;
    }
  }

  async get(id: string): Promise<GoalQuestion> {
    return this.read(join(await this.directory(), `${IdSchema.parse(id)}.json`), id);
  }

  async listPendingPage(offset: number, limit: number, accepts?: (question: GoalQuestion) => boolean): Promise<{ inquiries: GoalQuestion[]; totalCount: number }> {
    const directory = await this.directory();
    let entries;
    try { entries = await opendir(directory); }
    catch (error) {
      if (isMissing(error)) return { inquiries: [], totalCount: 0 };
      throw error;
    }
    const candidates: GoalQuestion[] = [];
    const capacity = offset + limit;
    let totalCount = 0;
    for await (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const question = await this.readListed(directory, entry.name);
      if (question?.status !== 'pending') continue;
      if (accepts !== undefined && !accepts(question)) continue;
      totalCount++;
      let position = 0;
      let end = candidates.length;
      while (position < end) {
        const middle = Math.floor((position + end) / 2);
        if (candidates[middle]!.id.localeCompare(question.id) < 0) position = middle + 1;
        else end = middle;
      }
      if (position >= capacity) continue;
      if (candidates.length === capacity) candidates.pop();
      candidates.splice(position, 0, question);
    }
    return { inquiries: candidates.slice(offset), totalCount };
  }

  /**
   * 限定読者の一覧。承認済みの登録元索引に載る ID だけを開き、範囲外の本文には触れない。
   * 索引の無い記録と、本文と索引が食い違う記録は含めない。
   */
  async listPendingPageForOrigins(
    offset: number, limit: number, originRepositories: readonly string[],
  ): Promise<{ inquiries: GoalQuestion[]; totalCount: number }> {
    const origins = new Set(originRepositories);
    if (origins.size === 0) return { inquiries: [], totalCount: 0 };
    const index = await this.readOriginIndex();
    const directory = await this.directory();
    const candidateIds = Object.entries(index.entries)
      .filter(([, entry]) => origins.has(entry.originRepository))
      .map(([id]) => id)
      .sort((left, right) => left.localeCompare(right));
    const inquiries: GoalQuestion[] = [];
    let totalCount = 0;
    const pageEnd = offset + limit;
    for (const id of candidateIds) {
      const question = await this.readIndexed(directory, id);
      if (question?.status !== 'pending') continue;
      if (totalCount >= offset && totalCount < pageEnd) inquiries.push(question);
      totalCount++;
    }
    return { inquiries, totalCount };
  }

  /**
   * 限定読者の取り下げ。承認済みの登録元索引に載る ID だけを開き、それ以外は
   * 存在しない ID と同じ not found にする。範囲外の本文は開かない。
   */
  async withdrawFromOrigins(id: string, reason: string | undefined, originRepositories: readonly string[]): Promise<GoalQuestion> {
    return withInquiryLock(this.configDirectory, async () => {
      const questionId = IdSchema.safeParse(id);
      if (!questionId.success) throw new Error('not found');
      const origins = new Set(originRepositories);
      const index = await this.readOriginIndex();
      const entry = index.entries[questionId.data];
      if (entry === undefined || !origins.has(entry.originRepository)) throw new Error('not found');
      const path = join(await this.directory(), `${questionId.data}.json`);
      let question: GoalQuestion;
      try { question = await this.read(path, questionId.data); }
      catch { throw new Error('not found'); }
      const withdrawn = withdrawInquiry(question, reason);
      return withdrawn === question ? question : this.write(path, withdrawn);
    });
  }

  async answer(id: string, answer: string | GoalAnswerInput,
    source: NonNullable<GoalQuestion['answer']>['source'] = 'tui'): Promise<GoalQuestion> {
    return this.update(id, (question) => answerInquiry(question, answer, source, 'human'));
  }

  async answerForPublication(id: string, answer: string | GoalAnswerInput,
    source: NonNullable<GoalQuestion['answer']>['source'] = 'tui'): Promise<GoalQuestion> {
    return this.update(id, (question) => ({
      ...answerInquiry(question, answer, source, 'human'), answerPublicationPending: true,
    }));
  }

  async markAnswerPublished(id: string): Promise<GoalQuestion> {
    return this.update(id, (question) => question.answerPublicationPending === true
      ? { ...question, answerPublicationPending: undefined }
      : question);
  }

  async withdraw(id: string, reason?: string, gate?: (question: GoalQuestion) => boolean | void): Promise<GoalQuestion> {
    return withInquiryLock(this.configDirectory, async () => {
      const path = join(await this.directory(), `${IdSchema.parse(id)}.json`);
      const accepts = (question: GoalQuestion): boolean => gate === undefined || gate(question) !== false;
      const question = await this.readAccepted(path, id, accepts);
      const withdrawn = withdrawInquiry(question, reason);
      return withdrawn === question ? question : this.write(path, withdrawn);
    });
  }

  private async update(id: string, transform: (question: GoalQuestion) => GoalQuestion): Promise<GoalQuestion> {
    return withInquiryLock(this.configDirectory, async () => {
      const path = join(await this.directory(), `${IdSchema.parse(id)}.json`);
      const question = await this.read(path, id);
      const updated = transform(question);
      return updated === question ? question : this.write(path, updated);
    });
  }

  /** 登録元を確かめられない記録と登録元が範囲の外の記録を、知らない ID と同じ not found にする。理由は報告処理にだけ渡す。 */
  private async readAccepted(path: string, id: string, accepts: (question: GoalQuestion) => boolean): Promise<GoalQuestion> {
    let question: GoalQuestion;
    try { question = await this.read(path, id); }
    catch (error) {
      await this.invalidFiles.invalid(path, error);
      throw new Error('not found');
    }
    if (!accepts(question)) throw new Error('not found');
    return question;
  }

  private async directory(): Promise<string> {
    const directory = this.owner.kind === 'workspace'
      ? join(this.configDirectory, 'workspaces', IdSchema.parse(this.owner.workspaceId))
      : join(this.configDirectory, 'projects', projectIdForCanonicalDirectory(await realpath(this.owner.repositoryDirectory)));
    return join(directory, INQUIRIES_DIRECTORY);
  }

  /** 索引は一覧の対象になる本文と同じ場所に置かず、読めないファイルの一覧に混ぜない。 */
  private async originIndexPath(): Promise<string> {
    return join(dirname(await this.directory()), ORIGIN_INDEX_FILE);
  }

  private async readOriginIndex(): Promise<OriginIndex> {
    const path = await this.originIndexPath();
    try {
      return OriginIndexSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      // 索引が無い・壊れているときは、登録元を証明できないものとして空にする（全件へは戻さない）。
      if (isMissing(error) || error instanceof SyntaxError || error instanceof z.ZodError) {
        return { version: 1, entries: {} };
      }
      throw error;
    }
  }

  /** 書き込み用の索引読取り。索引が無いときだけ空にし、破損時は既存索引を上書きせずエラーにする。 */
  private async readOriginIndexForWrite(path: string): Promise<OriginIndex> {
    try {
      return OriginIndexSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      if (isMissing(error)) return { version: 1, entries: {} };
      throw error;
    }
  }

  private async recordOrigin(originRepository: string, questionId: string): Promise<void> {
    const path = await this.originIndexPath();
    const current = await this.readOriginIndexForWrite(path);
    const index = OriginIndexSchema.parse({
      version: 1,
      entries: {
        ...current.entries,
        [questionId]: { originRepository, recordedAt: new Date().toISOString() },
      },
    });
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    writeFileAtomic(path, `${JSON.stringify(index, null, 2)}\n`, 0o600);
  }

  /** 限定読者の読み取り。索引と本文が食い違う記録は、知らせずに読み捨てる。 */
  private async readIndexed(directory: string, id: string): Promise<GoalQuestion | undefined> {
    try { return await this.read(join(directory, `${IdSchema.parse(id)}.json`), id); }
    catch { return undefined; }
  }

  private async read(path: string, id: string): Promise<GoalQuestion> {
    const question = StandaloneInquirySchema.parse(JSON.parse(await readFile(path, 'utf8')));
    if (question.id !== id) throw new Error('Saved question ID differs from its filename');
    return question;
  }

  private async readListed(directory: string, fileName: string): Promise<GoalQuestion | undefined> {
    const path = join(directory, fileName);
    let question;
    try { question = await this.read(path, IdSchema.parse(fileName.slice(0, -'.json'.length))); }
    catch (error) {
      await this.invalidFiles.invalid(path, error);
      return undefined;
    }
    this.invalidFiles.valid(path);
    return question;
  }

  private async assertUnusedId(path: string): Promise<void> {
    try { await access(path); }
    catch (error) {
      if (!isMissing(error)) throw error;
      return;
    }
    throw new Error('Question ID already exists');
  }

  private write(path: string, question: GoalQuestion): GoalQuestion {
    const parsed = StandaloneInquirySchema.parse(question);
    writeFileAtomic(path, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
    return parsed;
  }
}
