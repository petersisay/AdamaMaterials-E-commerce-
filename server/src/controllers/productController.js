const Product = require('../models/Product');
const Category = require('../models/Category');
const MaterialType = require('../models/MaterialType');
const AuditLog = require('../models/AuditLog');
const StorageService = require('../services/StorageService');
const AppError = require('../utils/appError');
const asyncHandler = require('../utils/asyncHandler');
const mongoose = require('mongoose');
const { calculateDistanceKm } = require('../config/serviceArea');

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Helper for parsing filters
const buildFilters = async (query) => {
  const filter = {};

  // Public listings are ONLY approved products
  filter.approvalStatus = 'APPROVED';

  // Category filter (support ID or Slug)
  if (query.category && query.category !== 'all' && query.category !== 'null' && query.category !== 'undefined') {
    if (mongoose.Types.ObjectId.isValid(query.category)) {
      filter.category = query.category;
    } else {
      const cat = await Category.findOne({ slug: String(query.category).toLowerCase().trim() });
      if (cat) {
        filter.category = cat._id;
      } else {
        // Explicit non-existent category slug should yield 0 results rather than ignoring filter
        filter.category = new mongoose.Types.ObjectId();
      }
    }
  }

  // Material type filter (support ID or Slug)
  if (query.materialType && query.materialType !== 'all' && query.materialType !== 'null' && query.materialType !== 'undefined') {
    if (mongoose.Types.ObjectId.isValid(query.materialType)) {
      filter.materialType = query.materialType;
    } else {
      const mat = await MaterialType.findOne({ slug: String(query.materialType).toLowerCase().trim() });
      if (mat) {
        filter.materialType = mat._id;
      } else {
        filter.materialType = new mongoose.Types.ObjectId();
      }
    }
  }

  // Condition filter
  if (query.condition) {
    const conditions = (Array.isArray(query.condition) ? query.condition : String(query.condition).split(','))
      .map((c) => c.trim())
      .filter(Boolean);
    if (conditions.length > 0) {
      filter.condition = { $in: conditions };
    }
  }

  // Price range filter (validated finite numbers)
  const hasMinPrice = query.minPrice !== undefined && query.minPrice !== '' && Number.isFinite(Number(query.minPrice));
  const hasMaxPrice = query.maxPrice !== undefined && query.maxPrice !== '' && Number.isFinite(Number(query.maxPrice));
  if (hasMinPrice || hasMaxPrice) {
    filter.price = {};
    if (hasMinPrice) filter.price.$gte = Number(query.minPrice);
    if (hasMaxPrice) filter.price.$lte = Number(query.maxPrice);
  }

  // Case-insensitive partial & multi-field search across name, description, category, materialType, and location
  const rawSearch = typeof query.search === 'string' ? query.search.trim().slice(0, 100) : '';
  if (rawSearch.length > 0) {
    const tokens = rawSearch.split(/\s+/).filter(Boolean).slice(0, 8);
    const andClauses = [];

    for (const token of tokens) {
      const tokenRegex = new RegExp(escapeRegex(token), 'i');
      const [matchingCats, matchingMats] = await Promise.all([
        Category.find({ $or: [{ name: tokenRegex }, { slug: tokenRegex }] }).select('_id'),
        MaterialType.find({ $or: [{ name: tokenRegex }, { slug: tokenRegex }] }).select('_id'),
      ]);

      const tokenOr = [
        { name: tokenRegex },
        { description: tokenRegex },
        { 'location.subCity': tokenRegex },
        { 'location.city': tokenRegex },
      ];
      if (matchingCats.length > 0) {
        tokenOr.push({ category: { $in: matchingCats.map((c) => c._id) } });
      }
      if (matchingMats.length > 0) {
        tokenOr.push({ materialType: { $in: matchingMats.map((m) => m._id) } });
      }
      andClauses.push({ $or: tokenOr });
    }

    if (andClauses.length > 0) {
      filter.$and = andClauses;
    }
  }

  // Stock availability
  if (query.inStock === 'true') {
    filter.quantity = { $gt: 0 };
  }

  return filter;
};

// 1. Get all public products (with filters & pagination & location-aware sorting)
exports.getPublicProducts = asyncHandler(async (req, res, next) => {
  const filter = await buildFilters(req.query);

  const { buyerLat, buyerLng, sortBy } = req.query;
  const hasBuyerLocation =
    buyerLat !== undefined &&
    buyerLng !== undefined &&
    !isNaN(Number(buyerLat)) &&
    !isNaN(Number(buyerLng));

  const numBuyerLat = hasBuyerLocation ? Number(buyerLat) : null;
  const numBuyerLng = hasBuyerLocation ? Number(buyerLng) : null;

  // Pagination params
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 12));
  const skip = (page - 1) * limit;

  // Standard MongoDB sorting (if not distance-based)
  let sortOption = { createdAt: -1 };
  if (sortBy === 'price-low') sortOption = { price: 1 };
  if (sortBy === 'price-high') sortOption = { price: -1 };
  if (sortBy === 'newest') sortOption = { createdAt: -1 };

  let products = await Product.find(filter)
    .populate('category', 'name slug')
    .populate('materialType', 'name slug')
    .populate('seller', 'name email sellerProfile.shopName sellerProfile.shopLocation')
    .sort(sortOption);

  // Attach distanceKm to each product if buyer coordinates are available
  let productsWithDistance = products.map((p) => {
    const doc = p.toObject();
    let distanceKm = null;

    const coords = p.seller?.sellerProfile?.shopLocation?.coordinates;
    if (hasBuyerLocation && Array.isArray(coords) && coords.length === 2 && coords[0] && coords[1]) {
      const sellerLng = coords[0];
      const sellerLat = coords[1];
      distanceKm = calculateDistanceKm(numBuyerLat, numBuyerLng, sellerLat, sellerLng);
    }

    doc.distanceKm = distanceKm;
    return doc;
  });

  // If buyer location is provided, default to NEAREST FIRST sorting (or when explicitly requested)
  if (hasBuyerLocation && (!sortBy || sortBy === 'nearest')) {
    productsWithDistance.sort((a, b) => {
      if (a.distanceKm === null && b.distanceKm === null) return 0;
      if (a.distanceKm === null) return 1;
      if (b.distanceKm === null) return -1;
      return a.distanceKm - b.distanceKm;
    });
  }

  const total = productsWithDistance.length;
  const paginatedProducts = productsWithDistance.slice(skip, skip + limit);

  res.status(200).json({
    success: true,
    count: paginatedProducts.length,
    total,
    pages: Math.ceil(total / limit),
    page,
    buyerLocation: hasBuyerLocation ? { lat: numBuyerLat, lng: numBuyerLng } : null,
    products: paginatedProducts,
  });
});

// 2. Get Single Product
exports.getProductById = asyncHandler(async (req, res, next) => {
  const { id } = req.params;

  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    return next(new AppError('Invalid product ID.', 404));
  }

  const product = await Product.findById(id)
    .populate('category', 'name slug description')
    .populate('materialType', 'name slug description')
    .populate('seller', 'name email sellerProfile.shopName sellerProfile.shopAddress sellerProfile.shopLocation');

  if (!product) {
    return next(new AppError('Product not found.', 404));
  }

  const isApproved = product.approvalStatus === 'APPROVED';

  let isSeller = false;
  if (req.user && product.seller) {
    const sellerId = product.seller._id ? product.seller._id.toString() : product.seller.toString();
    isSeller = sellerId === req.user._id.toString();
  }

  const isAdminOrStaff = req.user && ['ADMIN', 'STAFF'].includes(req.user.role);

  if (!isApproved && !isSeller && !isAdminOrStaff) {
    return next(new AppError('This product is pending review or not publicly available.', 403));
  }

  let relatedProducts = [];
  try {
    const categoryId = product.category?._id || product.category;
    if (categoryId) {
      relatedProducts = await Product.find({
        category: categoryId,
        approvalStatus: 'APPROVED',
        _id: { $ne: product._id },
      })
        .limit(4)
        .select('name price condition images');
    }
  } catch (relErr) {
    console.warn('Error fetching related products:', relErr.message);
  }

  res.status(200).json({
    success: true,
    product,
    relatedProducts,
  });
});

// Get Map Locations (Public Geocoded Supply Points across Adama)
exports.getMapLocations = asyncHandler(async (req, res, next) => {
  const products = await Product.find({ approvalStatus: 'APPROVED' })
    .populate('seller', 'name sellerProfile')
    .populate('category', 'name slug')
    .select('name price condition images location seller category');

  const adamaHubs = [
    { name: 'Adama Central Materials Depot', address: 'Kebele 04 Central Zone, Adama', coordinates: [39.2700, 8.5400], type: 'HUB' },
    { name: 'Bole Subcity Reclaimed Timber Yard', address: 'Bole Industrial Park, Adama', coordinates: [39.2780, 8.5420], type: 'SELLER' },
    { name: 'Geda Metals & Salvage Hub', address: 'Geda Subcity, Main Highway, Adama', coordinates: [39.2850, 8.5510], type: 'SELLER' },
    { name: 'Daka Construction Scrap Center', address: 'Daka Kebele 08, Adama', coordinates: [39.2610, 8.5320], type: 'SELLER' },
  ];

  res.status(200).json({
    success: true,
    count: products.length,
    locations: products,
    products,
    hubs: adamaHubs,
    data: products,
  });
});

// ================= SELLER PRODUCT CONTROLLERS =================

// Create Product (defaults to DRAFT or APPROVED)
exports.createProduct = asyncHandler(async (req, res, next) => {
  let { name, title, description, price, quantity, category, materialType, condition, location, images } = req.body;
  name = name || title || 'Reclaimed Material';

  // Category resolution
  if (!category || !mongoose.Types.ObjectId.isValid(category)) {
    let catDoc = null;
    if (category && typeof category === 'string') {
      catDoc = await Category.findOne({ $or: [{ slug: category.toLowerCase() }, { name: new RegExp(category, 'i') }] });
    }
    if (!catDoc) {
      catDoc = await Category.findOne({});
    }
    if (!catDoc) {
      catDoc = await Category.create({ name: 'General Materials', slug: 'general-materials', description: 'General building and salvaged materials' });
    }
    category = catDoc._id;
  }

  // MaterialType resolution
  if (!materialType || !mongoose.Types.ObjectId.isValid(materialType)) {
    let matDoc = null;
    if (materialType && typeof materialType === 'string') {
      matDoc = await MaterialType.findOne({ $or: [{ slug: materialType.toLowerCase() }, { name: new RegExp(materialType, 'i') }] });
    }
    if (!matDoc) {
      matDoc = await MaterialType.findOne({ category });
    }
    if (!matDoc) {
      matDoc = await MaterialType.findOne({});
    }
    if (!matDoc) {
      matDoc = await MaterialType.create({ name: 'Standard Reusable', slug: 'standard-reusable', category, description: 'Standard recyclable and reusable material' });
    }
    materialType = matDoc._id;
  }

  if (!images || !Array.isArray(images) || images.filter(img => img && typeof img === 'string' && img.trim().length > 0).length === 0) {
    const lower = (name || '').toLowerCase();
    if (lower.includes('wood') || lower.includes('timber') || lower.includes('pallet') || lower.includes('plank')) {
      images = ['https://images.unsplash.com/photo-1513694203232-719a280e022f?w=600&auto=format&fit=crop&q=80'];
    } else if (lower.includes('metal') || lower.includes('steel') || lower.includes('iron') || lower.includes('pipe') || lower.includes('rebar')) {
      images = ['https://images.unsplash.com/photo-1504917599217-d4dc5ebe6122?w=600&auto=format&fit=crop&q=80'];
    } else if (lower.includes('electric') || lower.includes('wire') || lower.includes('cable') || lower.includes('circuit')) {
      images = ['https://images.unsplash.com/photo-1518770660439-4636190af475?w=600&auto=format&fit=crop&q=80'];
    } else if (lower.includes('plastic') || lower.includes('barrel') || lower.includes('tank') || lower.includes('crate')) {
      images = ['https://images.unsplash.com/photo-1584473457406-6240486418e9?w=600&auto=format&fit=crop&q=80'];
    } else {
      images = ['https://images.unsplash.com/photo-1541888946425-d0fbb18086f6?w=600&auto=format&fit=crop&q=80'];
    }
  }

  const validConditions = ['New', 'Like New', 'Good', 'Fair', 'Used', 'Salvaged'];
  if (!validConditions.includes(condition)) {
    condition = 'Good';
  }

  // Validate realistic pricing & quantity
  let validatedPrice = Number(price);
  if (price !== undefined && (isNaN(validatedPrice) || !isFinite(validatedPrice) || validatedPrice < 1)) {
    return next(new AppError('Product price must be a valid positive amount of at least 1 ETB.', 400));
  }
  let validatedQty = Number(quantity);
  if (quantity !== undefined && (isNaN(validatedQty) || !isFinite(validatedQty) || !Number.isInteger(validatedQty) || validatedQty < 1)) {
    return next(new AppError('Initial product quantity must be an integer of at least 1.', 400));
  }

  const newProduct = await Product.create({
    name,
    description: description || 'High quality reusable material in Adama.',
    price: !isNaN(validatedPrice) && validatedPrice >= 1 ? validatedPrice : 100,
    quantity: !isNaN(validatedQty) && validatedQty >= 1 ? validatedQty : 1,
    category,
    materialType,
    condition,
    images,
    seller: req.user._id,
    approvalStatus: (req.user && req.user.role === 'ADMIN' && req.body.approvalStatus) ? req.body.approvalStatus : 'DRAFT',
    location: location || { subCity: 'Adama Kebele 04', city: 'Adama' },
  });

  res.status(201).json({
    success: true,
    product: newProduct,
    data: newProduct,
  });
});

// Get seller's own products
exports.getMyProducts = asyncHandler(async (req, res, next) => {
  const products = await Product.find({ seller: req.user._id })
    .populate('category', 'name slug')
    .populate('materialType', 'name slug')
    .sort({ createdAt: -1 });

  res.status(200).json({
    success: true,
    count: products.length,
    products,
  });
});

// Edit Product
exports.updateProduct = asyncHandler(async (req, res, next) => {
  const product = await Product.findById(req.params.id);

  if (!product) {
    return next(new AppError('Product not found.', 404));
  }

  const isOwner = (product.seller?._id || product.seller).toString() === req.user._id.toString();
  const isAdmin = req.user && req.user.role === 'ADMIN';

  if (!isOwner && !isAdmin) {
    return next(new AppError('You do not have permission to edit this product.', 403));
  }

  let newApprovalStatus = product.approvalStatus;
  if (isAdmin && req.body.approvalStatus) {
    newApprovalStatus = req.body.approvalStatus;
  } else if (!isAdmin && (req.body.name || req.body.images)) {
    // If title or images change fundamentally, require admin review
    if (['APPROVED', 'PENDING_APPROVAL'].includes(product.approvalStatus)) {
      newApprovalStatus = 'DRAFT';
    }
  }

  // Validate realistic pricing & quantity if updated
  if (req.body.price !== undefined) {
    const numPrice = Number(req.body.price);
    if (isNaN(numPrice) || !isFinite(numPrice) || numPrice < 1) {
      return next(new AppError('Product price must be a valid positive amount of at least 1 ETB.', 400));
    }
    req.body.price = numPrice;
  }
  if (req.body.quantity !== undefined) {
    const numQty = Number(req.body.quantity);
    if (isNaN(numQty) || !isFinite(numQty) || !Number.isInteger(numQty) || numQty < 0) {
      return next(new AppError('Product quantity must be a non-negative integer.', 400));
    }
    req.body.quantity = numQty;
  }

  const updatedProduct = await Product.findByIdAndUpdate(
    req.params.id,
    { ...req.body, seller: product.seller, approvalStatus: newApprovalStatus },
    { new: true, runValidators: true }
  );

  res.status(200).json({
    success: true,
    message: newApprovalStatus === 'APPROVED' ? 'Product updated successfully.' : 'Product updated and moved to DRAFT. Please submit for approval.',
    product: updatedProduct,
  });
});

// Delete Product
exports.deleteProduct = asyncHandler(async (req, res, next) => {
  const product = await Product.findById(req.params.id);

  if (!product) {
    return next(new AppError('Product not found.', 404));
  }

  const isOwner = (product.seller?._id || product.seller).toString() === req.user._id.toString();
  const isAdmin = req.user && req.user.role === 'ADMIN';

  if (!isOwner && !isAdmin) {
    return next(new AppError('You do not have permission to delete this product.', 403));
  }

  await product.deleteOne();

  res.status(200).json({
    success: true,
    message: 'Product deleted successfully.',
  });
});

// Submit Product for Review
exports.submitForReview = asyncHandler(async (req, res, next) => {
  const product = await Product.findById(req.params.id);

  if (!product) {
    return next(new AppError('Product not found.', 404));
  }

  if (product.seller.toString() !== req.user._id.toString()) {
    return next(new AppError('You do not own this product.', 403));
  }

  if (product.approvalStatus === 'APPROVED') {
    return next(new AppError('This product is already approved.', 400));
  }

  product.approvalStatus = 'PENDING_APPROVAL';
  await product.save();

  res.status(200).json({
    success: true,
    message: 'Product submitted for administrator review.',
    product,
  });
});

// Upload Product Images
exports.uploadImages = asyncHandler(async (req, res, next) => {
  if (!req.files || req.files.length === 0) {
    return next(new AppError('Please select at least one image file.', 400));
  }

  const uploadPromises = req.files.map((file) => StorageService.uploadImage(file));
  const imageUrls = await Promise.all(uploadPromises);

  res.status(200).json({
    success: true,
    message: `${imageUrls.length} images uploaded successfully.`,
    urls: imageUrls,
    images: imageUrls,
  });
});

// Backward-compatible route aliases
exports.getProductDetails = exports.getProductById;
exports.submitForApproval = exports.submitForReview;
exports.uploadProductImages = exports.uploadImages;