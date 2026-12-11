'use strict';

// Memperkecil gambar di browser sebelum diunggah (maks. 1280px, JPEG) agar ringan & cepat.
// Mengembalikan data URL "data:image/jpeg;base64,...".
async function prepareImage(file, maxSide = 1280) {
  if (!file || !/^image\/(png|jpeg|webp)$/.test(file.type)) {
    throw new Error('Pilih file gambar JPG, PNG, atau WebP.');
  }
  if (file.size > 12 * 1024 * 1024) throw new Error('Ukuran file terlalu besar (maks. 12 MB).');

  const objectUrl = URL.createObjectURL(file);
  const img = new Image();
  try {
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('File bukan gambar yang valid.'));
      img.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }

  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  // turunkan kualitas bertahap bila masih terlalu besar (batas server 1,5 MB)
  for (const quality of [0.85, 0.7, 0.55, 0.4]) {
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    if (dataUrl.length * 0.75 < 1.4 * 1024 * 1024) return dataUrl;
  }
  throw new Error('Gambar terlalu besar. Coba gambar lain.');
}
