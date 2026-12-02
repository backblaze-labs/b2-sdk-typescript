import type { AccountInfo } from '../auth/account-info.ts'
import { B2Error, FinishLargeFileResponseBodyError, NetworkError } from '../errors/index.ts'
import type { RetryOptions } from '../http/retry.ts'
import type { RawClient } from '../raw/index.ts'
import type { FileVersion } from '../types/file.ts'
import type { BucketId, LargeFileId } from '../types/ids.ts'
import { isAbortError, isTimeoutError } from '../util/abort.ts'
import { markAmbiguousFinishError } from './cancel.ts'
import { discardPartUploadUrls } from './part-url-pool.ts'

/** Context for safely finalizing a large file. */
export interface FinishLargeFileContext {
  readonly fileId: LargeFileId
  readonly bucketId: BucketId
  readonly fileName: string
  readonly partSha1s: readonly string[]
  readonly signal?: AbortSignal
  readonly retry?: Partial<RetryOptions>
}

/**
 * Calls `b2_finish_large_file` and classifies failures after dispatch that can
 * hide an already-committed file as ambiguous finish failures.
 *
 * @param raw - Low-level B2 API client.
 * @param accountInfo - Authorized account state.
 * @param context - Finish request data and reconciliation metadata.
 *
 * @returns The completed file version metadata.
 */
export async function finishLargeFileWithAbortReconciliation(
  raw: RawClient,
  accountInfo: AccountInfo,
  context: FinishLargeFileContext,
): Promise<FileVersion> {
  context.signal?.throwIfAborted()
  try {
    const result = await raw.finishLargeFile(
      accountInfo.getApiUrl(),
      accountInfo.getAuthToken(),
      {
        fileId: context.fileId,
        partSha1Array: context.partSha1s,
      },
      context.signal === undefined && context.retry === undefined
        ? undefined
        : {
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
            ...(context.retry !== undefined ? { retry: context.retry } : {}),
          },
    )
    discardPartUploadUrls(accountInfo, context.fileId)
    return result
  } catch (err) {
    if (err instanceof FinishLargeFileResponseBodyError) {
      throw finishLargeFileResponseBodyErrorWithContext(err, context)
    }
    if (isAmbiguousFinishDispatchFailure(err, context.signal)) {
      const ambiguous = new FinishLargeFileResponseBodyError(
        'b2_finish_large_file failed after dispatch; final file state is ambiguous.',
        {
          cause: err,
          fileId: context.fileId,
          bucketId: context.bucketId,
          fileName: context.fileName,
        },
      )
      // 5xx rejected as B2Error in 0.6.0; keep that type and flag ambiguity out of band.
      if (err instanceof B2Error) throw markAmbiguousFinishError(err, ambiguous)
      throw ambiguous
    }
    throw err
  }
}

function finishLargeFileResponseBodyErrorWithContext(
  err: FinishLargeFileResponseBodyError,
  context: FinishLargeFileContext,
): FinishLargeFileResponseBodyError {
  if (
    err.fileId === context.fileId &&
    err.bucketId === context.bucketId &&
    err.fileName === context.fileName
  ) {
    return err
  }
  return new FinishLargeFileResponseBodyError(err.message, {
    cause: err.cause ?? err,
    fileId: context.fileId,
    bucketId: context.bucketId,
    fileName: context.fileName,
  })
}

function isAmbiguousFinishDispatchFailure(err: unknown, signal: AbortSignal | undefined): boolean {
  if (err instanceof NetworkError) return true
  if (err instanceof B2Error && err.status >= 500 && err.status < 600) return true
  if (isTimeoutError(err)) return true
  if (signal?.aborted !== true) return false
  if (signal.reason !== undefined && Object.is(err, signal.reason)) return true
  return isAbortError(err)
}
