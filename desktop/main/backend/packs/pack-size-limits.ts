/** Compressed ZIP size ceiling shared by HTTP ingress and signed updates. */
export const MAX_PACK_ARCHIVE_BYTES = 512 * 1024 * 1024;

/** Bounded room for multipart framing around one maximum-sized archive. */
export const MAX_PACK_MULTIPART_BYTES = MAX_PACK_ARCHIVE_BYTES + 1024 * 1024;
