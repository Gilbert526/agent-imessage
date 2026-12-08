/** One text message held while its image was still downloading. */
export interface PendingSupplement { messageId: string; text: string }

/** Telegram message id mapped to the workspace file it carried. */
export interface MediaPath { messageId: string; path: string }

/**
 * One inbound image still being fetched. Persisted with the route state so a
 * restart resumes the download and the texts ta sent meanwhile are not lost.
 */
export interface PendingImage {
  /** Telegram message id of the photo update. */
  messageId: string
  fileId: string
  /** Caption ta wrote together with the photo. */
  caption: string
  /** Texts ta sent while the image was still downloading, in arrival order. */
  supplements: PendingSupplement[]
  phase: 'downloading' | 'ready' | 'split' | 'failed'
  /** True once the held text was admitted on its own at the split deadline. */
  splitInjected: boolean
  startedAt: number
  /** When the slow-download note was sent, so it is sent only once. */
  softNoticeAt?: number | undefined
  /** Bytes on disk at the last observation. */
  receivedBytes?: number | undefined
  /** Size promised by getFile, when it named one. */
  expectedBytes?: number | undefined
  /** Workspace-relative path of the finished file. */
  path?: string | undefined
  /** File extension hinted by the message itself, e.g. a document's file name. */
  extension?: string | undefined
  /** Local identity of the downloaded file. */
  digest?: string | undefined
  /** Why the download was abandoned. */
  failure?: string | undefined
}

/** Transport cursors only; execution and session history belong to DSH. */
export interface RouteState {
  seen: string[]
  channelCursor?: string
  weixinContext?: string
  /** Images queued for download, oldest first; at most one downloads at a time. */
  pendingImages?: PendingImage[] | undefined
  /**
   * Recent media message ids (both directions) and their workspace files, so a
   * quoted image or voice can be named instead of described generically.
   */
  mediaPaths?: MediaPath[] | undefined
}
export interface WeixinCredential { token: string; accountId: string; ownerUserId: string; baseUrl: string }
