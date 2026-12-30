#!/usr/bin/env tsx
/**
 * Metadata Compliance Checker (#1494, #1092).
 *
 * Reuses the shared page-file compliance rules from `src/utils/pageCompliance.ts`
 * so the CLI report and the App Health compliance check never drift apart.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  checkPageFilesCompliance,
  DEFAULT_VALID_SYSTEM_CATEGORIES,
  type PageComplianceInput,
  type PageComplianceIssue,
  type PageComplianceResult
} from '../src/utils/pageCompliance.js';

interface ComplianceReportIssue extends PageComplianceIssue {
  file: string;
  directory: string;
}

interface ComplianceRecommendation {
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  action: string;
  description: string;
}

interface ComplianceSummary {
  totalPages?: number;
  compliantPages?: number;
  nonCompliantPages?: number;
  complianceRate?: number;
  totalIssues?: number;
  issuesBySeverity?: Record<'HIGH' | 'MEDIUM' | 'LOW', number>;
}

interface ComplianceReport {
  totalPages: number;
  compliantPages: number;
  nonCompliantPages: number;
  issues: ComplianceReportIssue[];
  recommendations: ComplianceRecommendation[];
  summary: ComplianceSummary;
}

class MetadataComplianceChecker {
  pagesDir: string;
  requiredPagesDir: string;
  report: ComplianceReport;

  constructor(pagesDir = './pages', requiredPagesDir = './required-pages') {
    this.pagesDir = pagesDir;
    this.requiredPagesDir = requiredPagesDir;
    this.report = {
      totalPages: 0,
      compliantPages: 0,
      nonCompliantPages: 0,
      issues: [],
      recommendations: [],
      summary: {}
    };
  }

  async readDirectoryInputs(dirPath: string, directoryName: string): Promise<PageComplianceInput[]> {
    const inputs: PageComplianceInput[] = [];
    try {
      const files = await fs.readdir(dirPath);
      const mdFiles = files.filter((file) => file.endsWith('.md'));
      console.log(`\n📂 Checking ${directoryName} directory: ${mdFiles.length} files`);
      for (const file of mdFiles) {
        const filePath = path.join(dirPath, file);
        const relativePath = path.relative(process.cwd(), filePath);
        try {
          const rawContent = await fs.readFile(filePath, 'utf8');
          inputs.push({ fileName: file, rawContent, directory: directoryName, relativePath });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          this.report.issues.push({
            code: 'file-read-error',
            file: relativePath,
            directory: directoryName,
            severity: 'HIGH',
            issue: 'File read error',
            description: `Could not read file: ${message}`
          });
          this.report.totalPages++;
          this.report.nonCompliantPages++;
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Error reading directory ${dirPath}:`, message);
    }
    return inputs;
  }

  collectResults(results: PageComplianceResult[]): void {
    for (const result of results) {
      this.report.totalPages++;
      if (result.compliant) {
        this.report.compliantPages++;
        console.log(`  ✅ ${result.fileName}`);
      } else {
        this.report.nonCompliantPages++;
        console.log(`  ❌ ${result.fileName} (${result.issues.length} issues)`);
        for (const issue of result.issues) {
          this.report.issues.push({
            ...issue,
            file: result.relativePath,
            directory: result.directory
          });
        }
      }
    }
  }

  generateRecommendations(): void {
    const issueCounts: Record<string, number> = {};
    for (const issue of this.report.issues) {
      issueCounts[issue.issue] = (issueCounts[issue.issue] ?? 0) + 1;
    }

    const recommendations: ComplianceRecommendation[] = [];
    if (issueCounts['Missing frontmatter']) {
      recommendations.push({
        priority: 'HIGH',
        action: 'Add YAML frontmatter',
        description: `${issueCounts['Missing frontmatter']} files have no frontmatter metadata`
      });
    }
    if (issueCounts['Duplicate UUID']) {
      recommendations.push({
        priority: 'HIGH',
        action: 'Resolve duplicate UUIDs',
        description: `${issueCounts['Duplicate UUID']} files share a UUID with another page`
      });
    }
    if (issueCounts['Filename/UUID mismatch']) {
      recommendations.push({
        priority: 'MEDIUM',
        action: 'Rename files to match UUIDs',
        description: `${issueCounts['Filename/UUID mismatch']} files do not match {uuid}.md`
      });
    }
    this.report.recommendations = recommendations;
  }

  generateSummary(): void {
    const complianceRate = this.report.totalPages > 0
      ? Math.round((this.report.compliantPages / this.report.totalPages) * 100)
      : 100;
    const issuesBySeverity: Record<'HIGH' | 'MEDIUM' | 'LOW', number> = {
      HIGH: this.report.issues.filter((i) => i.severity === 'HIGH').length,
      MEDIUM: this.report.issues.filter((i) => i.severity === 'MEDIUM').length,
      LOW: this.report.issues.filter((i) => i.severity === 'LOW').length
    };
    this.report.summary = {
      totalPages: this.report.totalPages,
      compliantPages: this.report.compliantPages,
      nonCompliantPages: this.report.nonCompliantPages,
      complianceRate,
      totalIssues: this.report.issues.length,
      issuesBySeverity
    };
  }

  printReport(): void {
    console.log('\n📊 METADATA COMPLIANCE REPORT');
    console.log('='.repeat(50));
    console.log(`Total Pages: ${this.report.summary.totalPages}`);
    console.log(`Compliant Pages: ${this.report.summary.compliantPages} (${this.report.summary.complianceRate}%)`);
    console.log(`Non-Compliant Pages: ${this.report.summary.nonCompliantPages}`);
    console.log(`Total Issues: ${this.report.summary.totalIssues}`);
  }

  async saveReport(): Promise<string> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const reportFile = `metadata-compliance-report-${timestamp}.json`;
    const reportData = {
      generatedAt: new Date().toISOString(),
      ...this.report
    };
    await fs.writeFile(reportFile, JSON.stringify(reportData, null, 2));
    console.log(`\n💾 Full report saved to: ${reportFile}`);
    return reportFile;
  }

  async run(): Promise<void> {
    console.log('🔍 Starting Metadata Compliance Check...');
    const [pagesInputs, reqInputs] = await Promise.all([
      this.readDirectoryInputs(this.pagesDir, 'pages'),
      this.readDirectoryInputs(this.requiredPagesDir, 'required-pages')
    ]);
    const results = checkPageFilesCompliance([...pagesInputs, ...reqInputs], {
      validSystemCategories: DEFAULT_VALID_SYSTEM_CATEGORIES
    });
    this.collectResults(results);
    this.generateRecommendations();
    this.generateSummary();
    this.printReport();
    await this.saveReport();
    console.log('\n✨ Compliance check complete!');
    process.exit(this.report.summary.complianceRate === 100 ? 0 : 1);
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const checker = new MetadataComplianceChecker();
  checker.run().catch(console.error);
}

export default MetadataComplianceChecker;
