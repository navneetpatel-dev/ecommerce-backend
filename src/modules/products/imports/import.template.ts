import { Category } from '@database/models/category.model';
import { categoriesService } from '@modules/categories/categories.service';
import ExcelJS from 'exceljs';
import { IMPORT_FIELDS } from './import.fields';
import { escapeCsvField } from '@core/export/csvCell';
export const IMPORT_INSTRUCTIONS = [
  'Create drafts only. Publishing follows the normal review and vendor consent workflow.',
  'One row per variant. Repeat productKey to group variants. Shared product fields may be blank after the first row.',
  'Required: productKey, name, description, category, price, sku. Use category slug paths, for example home/cookware.',
  'price is before GST; mrp includes GST and applies to the whole product. Each variant must remain within MRP after GST.',
  'Use options such as Colour: Red; Size: M. Variants of one product need distinct option combinations.',
  'images and variantImages contain local filenames separated by |. Upload the actual image files in the next step. No public image URLs.',
  'First image is primary; image ordering follows filename order. Limit 10 images/product. Duplicate filenames must be renamed.',
  'Lists use |; specifications use Name: value; Name: value. codEnabled is true or false. Blank optional cells use defaults.',
  'Maximum 500 variant rows and 2MB source file. XLSX: one data sheet; formulas must be replaced with values.',
  'To fix a partial import, keep stable productKey values, replace the source, and validate again. Created groups will not be imported twice.',
];
const examples = [
  {
    productKey: 'cotton-tee',
    name: 'Cotton T-shirt',
    description: 'Soft cotton everyday T-shirt',
    category: 'clothing/t-shirts',
    price: '500',
    mrp: '800',
    sku: 'TEE-RED-M',
    stock: '20',
    options: 'Colour: Red; Size: M',
    images: 'tee-front.jpg|tee-back.jpg',
    variantImages: 'tee-red.jpg',
    weightGrams: '250',
  },
  {
    productKey: 'cotton-tee',
    price: '550',
    sku: 'TEE-BLUE-M',
    stock: '12',
    options: 'Colour: Blue; Size: M',
    variantImages: 'tee-blue.jpg',
    weightGrams: '250',
  },
];
const labels: Record<string, string> = {
  productKey: 'Product key',
  name: 'Product name',
  category: 'Category path',
  price: 'Selling price (ex GST)',
  mrp: 'MRP (inc GST)',
  weightGrams: 'Weight (g)',
  images: 'Image filenames',
  variantImages: 'Variant image filenames',
};
async function categoryExamples() {
  const categories = await Category.findAll({ where: { status: 'ACTIVE' }, limit: 50, order: [['name', 'ASC']] });
  return Promise.all(categories.map((category) => categoriesService.browsePath(category.id)));
}
export const templateCsv = async () => {
  const paths = await categoryExamples();
  return [
    IMPORT_FIELDS.map((field) => labels[field] || field).join(','),
    ...examples.map((row, index) =>
      IMPORT_FIELDS.map((field) =>
        escapeCsvField(
          field === 'category' && index === 0
            ? paths[0] || 'replace-with-active-category-path'
            : (row as Record<string, string>)[field] || '',
        ),
      ).join(','),
    ),
  ].join('\r\n');
};
export async function templateWorkbook() {
  const paths = await categoryExamples();
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Products');
  sheet.columns = IMPORT_FIELDS.map((key) => ({
    header: labels[key] || key,
    key,
    width: ['description', 'options', 'images'].includes(key) ? 45 : 22,
  }));
  examples.forEach((row, index) =>
    sheet.addRow({ ...row, ...(index === 0 ? { category: paths[0] || 'replace-with-active-category-path' } : {}) }),
  );
  sheet.getColumn('sku').numFmt = '@';
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.getRow(1).font = { bold: true };
  const help = workbook.addWorksheet('Instructions');
  help.getColumn(1).width = 120;
  for (const line of IMPORT_INSTRUCTIONS) help.addRow([line]);
  help.addRow(['Active category paths (first 50; additional active paths are accepted):']);
  for (const path of paths) help.addRow([path]);
  return workbook.xlsx.writeBuffer();
}
