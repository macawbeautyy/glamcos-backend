/**
 * Puts the stock of a cancelled order back on sale. A product that sold out
 * because of this order goes live again.
 */
const Product = require('../models/Product');

async function releaseStock(order) {
  for (const line of order.items) {
    const product = await Product.findOneAndUpdate(
      { _id: line.product, trackInventory: true },
      { $inc: { stock: line.quantity, totalSold: -line.quantity } },
      { new: true }
    ).select('stock status');
    if (product && product.status === 'out_of_stock' && product.stock > 0) {
      await Product.updateOne({ _id: product._id, status: 'out_of_stock' }, { status: 'active' });
    }
  }
}

module.exports = { releaseStock };
