const { getDefaultConfig } = require('expo/metro-config')
const { withUniwindConfig } = require('uniwind/metro')

const config = getDefaultConfig(__dirname)
const baseGetTransformOptions = config.transformer?.getTransformOptions

config.transformer = {
  ...config.transformer,
  getTransformOptions: async (...args) => {
    const base = baseGetTransformOptions ? await baseGetTransformOptions(...args) : {}
    return {
      ...base,
      transform: {
        ...base.transform,
        experimentalImportSupport: false,
        inlineRequires: true,
      },
    }
  },
}

module.exports = withUniwindConfig(config, {
  cssEntryFile: './global.css',
  dtsFile: './uniwind-types.d.ts',
})
