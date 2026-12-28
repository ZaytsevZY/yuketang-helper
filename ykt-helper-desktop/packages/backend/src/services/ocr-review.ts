import { createHash, randomUUID } from 'node:crypto';
import {
  ProblemType,
  type EditProblemOcrInput,
  type ProblemContext,
  type ProblemOcr,
} from '@ykt/contracts';

type Review = {
  source: string;
  contentSource?: string;
  revision: string;
  correction: ProblemOcr | null;
};

// Never modify an OCR task. Multiple questions may share its image and cache.
export class OcrReviews {
  readonly #edits = new Map<string, Review>();
  readonly #submitting = new Set<string>();

  wasEdited(problem: ProblemContext): boolean {
    return this.#edits.has(JSON.stringify([problem.lessonId, problem.id]));
  }

  beginSubmission(problem: ProblemContext) {
    const key = JSON.stringify([problem.lessonId, problem.id]);
    if (this.#submitting.has(key))
      throw new Error('该题正在提交，请等待结果。');
    this.#submitting.add(key);
    return () => this.#submitting.delete(key);
  }

  view(
    problem: ProblemContext,
    image: string,
    ownerScope: string | undefined,
    edit?: EditProblemOcrInput,
    imageDigest?: string,
  ): ProblemContext {
    const key = JSON.stringify([problem.lessonId, problem.id]);
    const sourceFor = (identity: string) =>
      createHash('sha256')
        .update(
          JSON.stringify([
            ownerScope,
            key,
            problem.presentationId,
            problem.slideId,
            identity,
            problem.type,
            problem.prompt,
            problem.options,
            problem.blanks,
            problem.optionMappingIssue,
          ]),
        )
        .digest('hex');
    const source = sourceFor(image);
    // Only verified bytes can bridge URLs. Keep all other source checks,
    // including account, lesson, slide and the original option order.
    const contentSource = imageDigest && sourceFor('sha256:' + imageDigest);
    let saved = this.#edits.get(key);
    if (saved?.source === source && contentSource) {
      if (saved.contentSource && saved.contentSource !== contentSource) {
        // The same address served a different image. Keep a revision marker
        // so an unavailable OCR task cannot bring the old correction back.
        saved = {
          source,
          contentSource,
          revision: randomUUID(),
          correction: null,
        };
        this.#edits.set(key, saved);
      } else {
        // The correction may have been saved before recognition finished.
        saved.contentSource = contentSource;
      }
    }
    if (
      saved?.source !== source &&
      (!contentSource || saved?.contentSource !== contentSource)
    )
      saved = undefined;
    if (edit) {
      if (this.#submitting.has(key))
        throw new Error('该题正在提交，请等待结果后再修订。');
      if (edit.revision !== (saved?.revision ?? source))
        throw new Error('题面已变化，请刷新后重新核对。');
      saved = {
        source,
        ...(contentSource ? { contentSource } : {}),
        revision: randomUUID(),
        correction:
          edit.correction === null
            ? null
            : correction(problem, edit.correction),
      };
      this.#edits.set(key, saved);
    }
    const ocrRevision = saved?.revision ?? source;
    if (!saved?.correction) return { ...problem, ocrRevision };
    return {
      ...problem,
      ocrRevision,
      ocr: {
        ...saved.correction,
        originalText: problem.ocr?.text ?? '',
        ...(problem.ocr?.optionMappingIssue
          ? { optionMappingIssue: problem.ocr.optionMappingIssue }
          : {}),
      },
    };
  }
}

function correction(
  problem: ProblemContext,
  input: NonNullable<EditProblemOcrInput['correction']>,
): ProblemOcr {
  const prompt = typeof input?.prompt === 'string' && input.prompt.trim();
  if (!prompt || !Array.isArray(input.options))
    throw new Error('请填写题干并核对选项。');
  const choice =
    problem.type === ProblemType.SingleChoice ||
    problem.type === ProblemType.MultipleChoice ||
    problem.type === ProblemType.Poll;
  const expected = problem.options.length;
  const count = input.options.length;
  if (
    choice
      ? count < 2 || count > 26 || (expected && count !== expected)
      : count !== 0
  )
    throw new Error('选项数量与题目不符，请核对原图。');
  const options = Array.from(input.options, (item, index) => {
    const key = String.fromCharCode(65 + index);
    if (item?.key !== key || typeof item.text !== 'string' || !item.text.trim())
      throw new Error('请逐项填写并保留原有选项字母。');
    return { key, text: item.text.trim() };
  });
  const text = [
    prompt,
    ...options.map((item) => `${item.key}. ${item.text}`),
  ].join('\n');
  if (text.length > 32000) throw new Error('修订题面不能超过 32000 字。');
  return {
    status: 'ready',
    corrected: true,
    prompt,
    options,
    text,
    message: '本次运行已人工修订。',
  };
}
