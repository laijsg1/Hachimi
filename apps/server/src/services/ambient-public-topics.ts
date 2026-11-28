const topics = [
  'Accessible web design', 'Additive manufacturing', 'Air pollution', 'Antibiotic resistance',
  'Artificial intelligence', 'Battery recycling', 'Biodiversity', 'Bioinformatics',
  'Building insulation', 'Carbon capture and storage', 'Circular economy', 'Climate change',
  'Cloud computing', 'Computer vision', 'Container orchestration', 'Data compression',
  'Database migration', 'Differential privacy', 'Digital preservation', 'Distributed computing',
  'Drought monitoring', 'Edge computing', 'Electric vehicles', 'Energy storage',
  'Federated learning', 'Food security', 'Geothermal energy', 'Graph neural networks',
  'GraphQL', 'Heat pumps', 'High-performance computing', 'Human–computer interaction',
  'Hydrogen fuel', 'Information retrieval', 'Internet of things', 'JavaScript', 'Kubernetes',
  'Large language models', 'Linux kernel', 'Machine learning', 'Machine translation',
  'Model quantization', 'Natural language processing', 'Node.js', 'Open science', 'OpenTelemetry',
  'Photovoltaics', 'PostgreSQL', 'Precision agriculture', 'Privacy-enhancing technologies',
  'Public transport', 'Python', 'Quantum computing', 'Reinforcement learning',
  'Renewable energy', 'Retrieval-augmented generation', 'Robotics', 'Rust', 'Satellite imagery',
  'Sensor calibration', 'Signal processing', 'Solar energy', 'Speech recognition', 'SQLite',
  'Supply chain management', 'Sustainable aviation fuel', 'TypeScript', 'Urban planning',
  'Vector databases', 'Water purification', 'Web accessibility', 'WebAssembly', 'Wind power',
] as const

const key = (query: string) => query.normalize('NFKC').trim().replace(/ +/gu, ' ').toLowerCase()
const directory = new Map<string, string>(topics.map((topic) => [key(topic), topic]))

export const ambientPublicTopics = topics
export const canonicalPublicTopic = (query: string) => directory.get(key(query))
