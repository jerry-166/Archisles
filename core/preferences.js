function validProfile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { nickname, avatarText, avatarImage } = value;
  return Object.keys(value).every((key) => ['nickname', 'avatarText', 'avatarImage'].includes(key))
    && typeof nickname === 'string' && nickname.trim() === nickname && (nickname === '我' || nickname.length >= 2 && nickname.length <= 16)
    && typeof avatarText === 'string' && avatarText.length <= 12 && !!avatarText.trim()
    && (avatarImage === '' || typeof avatarImage === 'string' && avatarImage.length <= 42000
      && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(avatarImage));
}

const validators = {
  nativeNotifications: (value) => typeof value === 'boolean',
  completionToasts: (value) => typeof value === 'boolean',
  reducedMotion: (value) => typeof value === 'boolean',
  theme: (value) => ['light', 'dark'].includes(value),
  density: (value) => ['comfortable', 'compact'].includes(value),
  profile: validProfile,
};

export function validatePreferencePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)
    || Object.entries(patch).some(([key, value]) => !Object.hasOwn(validators, key) || !validators[key](value))) {
    throw new Error('应用配置无效');
  }
}
