import { deleteS3ObjectIfReplaced } from '@core/s3';

/** The file store, as category pictures use it (a seam so tests can watch it). */
export const categoryMedia = {
  removeReplaced: (previousUrl: string | null | undefined, nextUrl: string | null | undefined) =>
    deleteS3ObjectIfReplaced(previousUrl, nextUrl),
};
