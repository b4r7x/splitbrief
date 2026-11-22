import type { Attachment } from '../schemas/attachment.js';

export function imageRef(image: Pick<Attachment, 'id'>): string {
  return `[image:${image.id}]`;
}

export function distinctImages(images: readonly Attachment[]): Attachment[] {
  return [...new Map(images.map((image) => [image.id, image])).values()];
}

export function imageLegend(images: readonly Attachment[]): string {
  if (images.length === 0) return '';
  const lines = images.map((image, index) => `${imageRef(image)} = attached image ${index + 1}`);
  return `\n\nImages referenced above, in attachment order:\n${lines.join('\n')}`;
}
