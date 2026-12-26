export const origins = {
  primary: (import.meta.env?.VITE_PRIMARY_API_URL || 'https://iimt-7iy6.onrender.com').replace(/\/+$/, ''),
  secondary: (import.meta.env?.VITE_SECONDARY_API_URL || 'https://iimt-yfro.onrender.com').replace(/\/+$/, '')
};
