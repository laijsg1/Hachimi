import type { VaultTemplate } from '@hachimi/protocol'
import { Button } from '../framework/vendor/ui/button.tsx'

type Param = VaultTemplate['paramSpecs'][number]
const positions = ['path', 'query', 'body'] as const
const types = ['string', 'number', 'boolean'] as const

export function VaultParamEditor({ params, onChange }: { params: Param[]; onChange: (params: Param[]) => void }) {
  const update = (index: number, patch: Partial<Param>) => onChange(params.map((param, i) => i === index ? { ...param, ...patch } : param))
  return <fieldset className="grid min-w-0 gap-2">
    <legend className="mb-2 text-sm font-medium">声明参数</legend>
    {params.map((param, index) => <fieldset key={index} className="vault-param">
      <legend className="sr-only">参数 {index + 1}</legend>
      <label className="vault-field">参数名<input className="dot-field" value={param.name} required maxLength={64}
        onChange={(event) => update(index, { name: event.target.value })} /></label>
      <label className="vault-field">位置<select className="dot-field" value={param.in} onChange={(event) => {
        const position = positions.find((value) => value === event.target.value) ?? 'query'
        update(index, { in: position, required: position === 'path' || param.required })
      }}>{positions.map((position) => <option key={position}>{position}</option>)}</select></label>
      <label className="vault-field">类型<select className="dot-field" value={param.type} onChange={(event) => {
        const type = types.find((value) => value === event.target.value) ?? 'string'
        update(index, { type, maxLength: type === 'string' ? param.maxLength : undefined })
      }}>{types.map((type) => <option key={type}>{type}</option>)}</select></label>
      {param.type === 'string' && <label className="vault-field">最大长度（可选）<input className="dot-field" type="number"
        min={1} max={param.in === 'path' ? 256 : 8192} value={param.maxLength ?? ''}
        onChange={(event) => update(index, { maxLength: event.target.value ? event.target.valueAsNumber : undefined })} /></label>}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={param.required} disabled={param.in === 'path'}
        onChange={(event) => update(index, { required: event.target.checked })} />必填</label>
      <Button type="button" size="sm" variant="ghost" onClick={() => onChange(params.filter((_, i) => i !== index))}>移除参数</Button>
    </fieldset>)}
    <Button type="button" size="sm" variant="outline" className="justify-self-start" disabled={params.length >= 32}
      onClick={() => onChange([...params, { name: '', in: 'query', type: 'string', required: false }])}>添加参数</Button>
  </fieldset>
}
