const root = require('../../.dependency-cruiser.cjs')

module.exports = process.cwd() === __dirname ? {
  ...root,
  forbidden: root.forbidden.map((rule) => rule.name === 'sqlite-only-in-db'
    ? { ...rule, from: { pathNot: '^src/db/' } }
    : rule),
} : root
