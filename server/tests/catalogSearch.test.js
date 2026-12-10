process.env.NODE_ENV = 'test';
const dotenv = require('dotenv');
const path = require('path');
dotenv.config({ path: path.join(__dirname, '../../.env.example') });

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/models/User');
const Category = require('../src/models/Category');
const MaterialType = require('../src/models/MaterialType');
const Product = require('../src/models/Product');
const ensureApprovedProductsExist = require('../src/jobs/seedProducts');

let server, serverUrl, mongoServer;
let sellerId, furnitureCatId, metalCatId, woodMatId, metalMatId, plasticMatId;
let rebarProductId, barrelProductId, palletProductId, draftProductId;

const startServer = () =>
  new Promise((resolve) => {
    server = app.listen(0, () => {
      serverUrl = `http://localhost:${server.address().port}/api/v1`;
      resolve();
    });
  });

const api = async (method, urlPath, body, cookie) => {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    ...(body && { body: JSON.stringify(body) }),
  };
  const res = await fetch(`${serverUrl}${urlPath}`, opts);
  let data;
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { status: res.status, data };
};

test.describe('Catalog Stability & Product Search Suite', () => {
  test.before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await startServer();

    const seller = await User.create({
      name: 'Abebe Materials',
      email: 'abebe.search@test.com',
      password: 'Password123!',
      role: 'SELLER',
      roles: ['SELLER'],
      isActive: true,
      isSellerApproved: true,
      sellerProfile: {
        shopName: 'Abebe Salvage Depot',
        approvalStatus: 'APPROVED',
      },
    });
    sellerId = seller._id;

    const furnitureCat = await Category.create({
      name: 'Furniture',
      slug: 'furniture',
      description: 'Desks, chairs, pallets',
    });
    furnitureCatId = furnitureCat._id;

    const metalCat = await Category.create({
      name: 'Industrial Scrap & Heavy Materials',
      slug: 'industrial-scrap-heavy-materials',
      description: 'Scrap steel, copper, rebar',
    });
    metalCatId = metalCat._id;

    const woodMat = await MaterialType.create({ name: 'Wood', slug: 'wood' });
    woodMatId = woodMat._id;
    const metalMat = await MaterialType.create({ name: 'Metal', slug: 'metal' });
    metalMatId = metalMat._id;
    const plasticMat = await MaterialType.create({ name: 'Plastic', slug: 'plastic' });
    plasticMatId = plasticMat._id;

    const rebar = await Product.create({
      name: 'Scrap Iron Rebar & Steel Rod Cutoffs (Bundle of 25)',
      description: 'Assorted steel rebar offcuts from 10mm to 16mm diameter.',
      price: 3200,
      quantity: 4,
      category: metalCatId,
      materialType: metalMatId,
      condition: 'Salvaged',
      images: ['https://example.com/rebar.jpg'],
      seller: sellerId,
      approvalStatus: 'APPROVED',
      location: { subCity: 'Kebele 01', city: 'Adama' },
    });
    rebarProductId = rebar._id.toString();

    const barrel = await Product.create({
      name: 'Heavy-Duty Used Plastic Water Barrels (200L - Blue)',
      description: 'Food-grade HDPE blue barrels with clamp lids.',
      price: 2100,
      quantity: 6,
      category: furnitureCatId,
      materialType: plasticMatId,
      condition: 'Good',
      images: ['https://example.com/barrel.jpg'],
      seller: sellerId,
      approvalStatus: 'APPROVED',
      location: { subCity: 'Kebele 06', city: 'Adama' },
    });
    barrelProductId = barrel._id.toString();

    const pallet = await Product.create({
      name: 'Usable Pine Wood Pallets',
      description: 'Batch of 10 clean pine wood pallets for shelving.',
      price: 400,
      quantity: 8,
      category: furnitureCatId,
      materialType: woodMatId,
      condition: 'Good',
      images: ['https://example.com/pallet.jpg'],
      seller: sellerId,
      approvalStatus: 'APPROVED',
      location: { subCity: 'Bole', city: 'Adama' },
    });
    palletProductId = pallet._id.toString();

    const draft = await Product.create({
      name: 'Hidden Draft Steel Sheet',
      description: 'Should never appear in public search or be auto-approved.',
      price: 1500,
      quantity: 2,
      category: metalCatId,
      materialType: metalMatId,
      condition: 'Used',
      images: ['https://example.com/draft.jpg'],
      seller: sellerId,
      approvalStatus: 'DRAFT',
      location: { subCity: 'Boku', city: 'Adama' },
    });
    draftProductId = draft._id.toString();
  });

  test.after(async () => {
    if (server) server.close();
    await mongoose.connection.close();
    if (mongoServer) await mongoServer.stop();
  });

  test('Catalog stability: repeated fetches return identical product records', async () => {
    const res1 = await api('GET', '/products?sortBy=newest');
    const res2 = await api('GET', '/products?sortBy=newest');

    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(res1.data.total, 3);
    assert.deepStrictEqual(
      res1.data.products.map((p) => ({ id: p._id, name: p.name, price: p.price, images: p.images })),
      res2.data.products.map((p) => ({ id: p._id, name: p.name, price: p.price, images: p.images }))
    );
  });

  test('Idempotent seeder: running ensureApprovedProductsExist does not overwrite existing products or approve drafts', async () => {
    const result = await ensureApprovedProductsExist();
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.seeded, false);

    const rebar = await Product.findById(rebarProductId);
    assert.strictEqual(rebar.name, 'Scrap Iron Rebar & Steel Rod Cutoffs (Bundle of 25)');
    assert.strictEqual(rebar.images[0], 'https://example.com/rebar.jpg');
    assert.strictEqual(rebar.price, 3200);

    const draft = await Product.findById(draftProductId);
    assert.strictEqual(draft.approvalStatus, 'DRAFT', 'Draft product must remain DRAFT');
  });

  test('Product details: returns exact matching name, description, image, and price', async () => {
    const res = await api('GET', `/products/${rebarProductId}`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.product.name, 'Scrap Iron Rebar & Steel Rod Cutoffs (Bundle of 25)');
    assert.strictEqual(res.data.product.description, 'Assorted steel rebar offcuts from 10mm to 16mm diameter.');
    assert.strictEqual(res.data.product.images[0], 'https://example.com/rebar.jpg');
    assert.strictEqual(res.data.product.price, 3200);
  });

  test('Search: exact, partial, case-insensitive, and whitespace-trimmed queries work', async () => {
    const exact = await api('GET', '/products?search=' + encodeURIComponent('Usable Pine Wood Pallets'));
    assert.strictEqual(exact.data.total, 1);
    assert.strictEqual(exact.data.products[0]._id, palletProductId);

    const partial = await api('GET', '/products?search=reb');
    assert.strictEqual(partial.data.total, 1);
    assert.strictEqual(partial.data.products[0]._id, rebarProductId);

    const upper = await api('GET', '/products?search=REBAR');
    const mixed = await api('GET', '/products?search=' + encodeURIComponent('  ReBaR  '));
    assert.strictEqual(upper.data.total, 1);
    assert.strictEqual(mixed.data.total, 1);
    assert.strictEqual(upper.data.products[0]._id, rebarProductId);
    assert.strictEqual(mixed.data.products[0]._id, rebarProductId);
  });

  test('Search: matches description, category, materialType, and location', async () => {
    // Description match
    const descRes = await api('GET', '/products?search=HDPE');
    assert.strictEqual(descRes.data.total, 1);
    assert.strictEqual(descRes.data.products[0]._id, barrelProductId);

    // Category match
    const catRes = await api('GET', '/products?search=Industrial');
    assert.strictEqual(catRes.data.total, 1);
    assert.strictEqual(catRes.data.products[0]._id, rebarProductId);

    // MaterialType match
    const matRes = await api('GET', '/products?search=plastic');
    assert.strictEqual(matRes.data.total, 1);
    assert.strictEqual(matRes.data.products[0]._id, barrelProductId);

    // Location match
    const locRes = await api('GET', '/products?search=Bole');
    assert.strictEqual(locRes.data.total, 1);
    assert.strictEqual(locRes.data.products[0]._id, palletProductId);
  });

  test('Search: multi-word query, combined filters, clearing search, and empty state', async () => {
    // Multi-word non-adjacent match
    const multi = await api('GET', '/products?search=' + encodeURIComponent('water 200L'));
    assert.strictEqual(multi.data.total, 1);
    assert.strictEqual(multi.data.products[0]._id, barrelProductId);

    // Combine search + category + price filter
    const combined = await api('GET', '/products?search=Adama&category=furniture&minPrice=1000&maxPrice=3000');
    assert.strictEqual(combined.data.total, 1);
    assert.strictEqual(combined.data.products[0]._id, barrelProductId);

    // Whitespace-only search restores full catalog
    const cleared = await api('GET', '/products?search=' + encodeURIComponent('   '));
    assert.strictEqual(cleared.data.total, 3);

    // Nonexistent product returns clear empty result
    const empty = await api('GET', '/products?search=nonexistent_xyz_item');
    assert.strictEqual(empty.status, 200);
    assert.strictEqual(empty.data.total, 0);
    assert.deepStrictEqual(empty.data.products, []);
  });

  test('Reconciliation: moves legacy non-material items to DRAFT, seeds genuine Adama materials, and runs at most once', async () => {
    const legacy = await Product.create({
      name: 'High-Gloss Ceramic Tea Mug',
      description: 'Legacy ACE mug',
      price: 450,
      quantity: 10,
      category: furnitureCatId,
      materialType: plasticMatId,
      condition: 'Good',
      images: ['https://example.com/mug.jpg'],
      seller: sellerId,
      approvalStatus: 'APPROVED',
      location: { subCity: 'Kebele 04', city: 'Adama' },
    });

    const firstRun = await ensureApprovedProductsExist.reconcileAdamaMaterialsCatalog();
    assert.strictEqual(firstRun.success, true);
    assert.strictEqual(firstRun.hiddenCount, 1);

    const legacyAfter = await Product.findById(legacy._id);
    assert.strictEqual(legacyAfter.approvalStatus, 'DRAFT', 'Legacy item must be hidden from public catalog without deletion');

    // Genuine Adama materials must now be present and approved
    const motor = await Product.findOne({ name: 'Used 3-Phase Industrial Electric Motor (5.5kW)', approvalStatus: 'APPROVED' });
    assert.ok(motor, 'Genuine Adama industrial motor must be seeded and approved');

    // Second run must be a no-op and preserve any edits
    await Product.updateOne({ _id: motor._id }, { $set: { price: 19999 } });
    const secondRun = await ensureApprovedProductsExist.reconcileAdamaMaterialsCatalog();
    assert.strictEqual(secondRun.alreadyMigrated, true);

    const motorAfterSecondRun = await Product.findById(motor._id);
    assert.strictEqual(motorAfterSecondRun.price, 19999, 'Subsequent startups must preserve seller edits');
  });
});
