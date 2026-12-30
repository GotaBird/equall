import * as cheerio from 'cheerio'
import type {
  ScannerAdapter,
  ScanContext,
  EquallIssue,
  FileType,
} from '../types.js'
import { errorText } from '../utils/error-text.js'
import { outOfTime } from '../utils/limits.js'
import { extractHtml } from '../utils/html-extract.js'

export class ErrorIdentificationScanner implements ScannerAdapter {
  name = 'error-identification'
  version = '1.0.0'
  fileTypes: FileType[] = ['html', 'vue', 'svelte', 'astro']
  coveredCriteria = ['3.3.1']

  async isAvailable(): Promise<boolean> {
    return true // cheerio is bundled
  }

  async scan(context: ScanContext): Promise<EquallIssue[]> {
    const scannableFiles = context.files.filter(
      (f) => this.fileTypes.includes(f.type)
    )

    const allIssues: EquallIssue[] = []

    for (const file of scannableFiles) {
      if (outOfTime(context, this.name, file.path)) continue
      try {
        const html = extractHtml(file.content, file.type)
        if (!html.trim()) continue

        const $ = cheerio.load(html)

        // Check: [aria-invalid="true"] without aria-errormessage or aria-describedby
        $('[aria-invalid="true"]').each((_, el) => {
          const $el = $(el)
          const hasErrorMessage = !!$el.attr('aria-errormessage')
          const hasDescribedBy = !!$el.attr('aria-describedby')

          if (!hasErrorMessage && !hasDescribedBy) {
            const snippet = $.html(el)?.slice(0, 200) ?? null

            allIssues.push({
              scanner: 'error-identification',
              scanner_rule_id: 'aria-invalid-no-message',
              wcag_criteria: ['3.3.1'],
              wcag_level: 'A',
              pour: 'understandable',
              file_path: file.path,
              line: null,
              column: null,
              html_snippet: snippet,
              severity: 'moderate',
              message: 'Element with aria-invalid="true" has no aria-errormessage or aria-describedby to describe the error',
              help_url: 'https://www.w3.org/WAI/WCAG22/Understanding/error-identification',
              suggestion: 'Add aria-errormessage pointing to an element that describes the error, or use aria-describedby to link to an error description.',
            })
          }
        })
        context.analysed?.push({ scanner: this.name, file_path: file.path })
      } catch (error) {
        context.unchecked?.push({ scanner: this.name, file_path: file.path, reason: 'analysis_error' })
        context.diagnostics?.push(`[error-identification] ${file.path} could not be analysed: ${errorText(error)}`)
      }
    }

    return allIssues
  }
}
