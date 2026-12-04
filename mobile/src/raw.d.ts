// A file's text, as Vite (and so the tests) imports it with `?raw`.
declare module '*?raw' {
  const text: string
  export default text
}
