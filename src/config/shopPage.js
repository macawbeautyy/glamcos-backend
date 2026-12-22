/**
 * What the Shop homepage shows until someone changes it in the Admin Panel
 * (Shop > Shop page). An item without a picture uses the one inside the app,
 * found by its key. `words` are looked for in a product's name and tags, and
 * for ingredients in its ingredient list too.
 */
module.exports = {
  show: { concerns: true, reels: true, ingredients: true, trust: true, help: true },
  concerns: [
    { key: 'hairfall', name: 'Anti-Hairfall', color: '#8A4B2F', words: ['hair fall', 'hairfall'] },
    { key: 'dark-spots', name: 'Dark Spots', color: '#A8501F', words: ['dark spot', 'pigment', 'kojic'] },
    { key: 'dandruff', name: 'Dandruff Control', color: '#1D6594', words: ['dandruff'] },
    { key: 'brightening', name: 'Brightening', color: '#8F5B00', words: ['brighten', 'vitamin c'] },
    { key: 'acne', name: 'Acne & Pores', color: '#2C7048', words: ['acne', 'pimple', 'salicylic', 'niacinamide'] },
  ],
  ingredients: [
    { key: 'keratin', name: 'Keratin', color: '#8F5B00', words: ['keratin'] },
    { key: 'hyaluronic', name: 'Hyaluronic Acid', color: '#1D6594', words: ['hyaluronic'] },
    { key: 'argan', name: 'Argan Oil', color: '#8A4B2F', words: ['argan'] },
    { key: 'aloe', name: 'Aloe Vera', color: '#2C7048', words: ['aloe'] },
    { key: 'caffeine', name: 'Caffeine', color: '#6B3F2A', words: ['caffeine'] },
  ],
  trust: { title: "India's Trusted Professional Beauty Store", points: ['Salon-Grade Products', 'Original Brands', 'Best Offers'] },
  help: { title: 'Need Help?', line: 'Chat with our support team' },
};
