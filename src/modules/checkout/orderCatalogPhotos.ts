import type { Transaction } from 'sequelize';
import { ProductImage } from '@database/models/productImage.model';

export async function orderCatalogPhotos(productIds: string[], transaction: Transaction) {
  const images = await ProductImage.findAll({
    where: { productId: productIds },
    attributes: ['id', 'url', 'variantId', 'productId', 'isPrimary', 'createdAt'],
    order: [['isPrimary', 'DESC'], ['createdAt', 'ASC'], ['id', 'ASC']],
    transaction,
  });
  const byProduct = new Map<string, ProductImage[]>();
  for (const image of images) {
    const photos = byProduct.get(image.productId);
    if (photos) photos.push(image);
    else byProduct.set(image.productId, [image]);
  }
  return (productId: string, variantId: string): string | null => {
    const photos = byProduct.get(productId) ?? [];
    return (photos.find((photo) => photo.variantId === variantId) ??
      photos.find((photo) => !photo.variantId) ?? photos[0])?.url ?? null;
  };
}
