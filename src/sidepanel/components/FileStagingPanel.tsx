import { useEffect, useRef, useState } from "react";
import { Paperclip, X } from "lucide-react";
import { MAX_STAGED_FILES } from "../../shared/defaults";
import { MAX_STAGED_UPLOAD_BYTES, formatFileSize } from "../../shared/fileData";
import { createId } from "../../shared/ids";
import {
  addStagedUploadFile,
  loadStagedUploadFiles,
  removeStagedUploadFile,
} from "../../shared/storage";
import type { StagedUploadFile } from "../../shared/types";

interface FileStagingPanelProps {
  disabled?: boolean;
  externalFiles?: StagedUploadFile[];
  onFilesChange?: (files: StagedUploadFile[]) => void;
  hideChips?: boolean;
}

export function FileStagingPanel({
  disabled = false,
  externalFiles,
  onFilesChange,
  hideChips = false,
}: FileStagingPanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [stagedFiles, setStagedFiles] = useState<StagedUploadFile[]>([]);
  const [status, setStatus] = useState<string | undefined>();

  useEffect(() => {
    let mounted = true;
    void loadStagedUploadFiles().then((files) => {
      if (mounted) {
        setStagedFiles(files);
        onFilesChange?.(files);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const displayedFiles = externalFiles ?? stagedFiles;

  async function handleChooseFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) {
      return;
    }

    let latest = displayedFiles;
    const errors: string[] = [];
    for (const file of Array.from(fileList)) {
      if (latest.length >= MAX_STAGED_FILES) {
        errors.push(`Up to ${MAX_STAGED_FILES} files can be staged.`);
        break;
      }
      if (file.size > MAX_STAGED_UPLOAD_BYTES) {
        errors.push(
          `${file.name} exceeds ${formatFileSize(MAX_STAGED_UPLOAD_BYTES)}.`,
        );
        continue;
      }
      const dataUrl = await readFileAsDataUrl(file);
      const nextFile: StagedUploadFile = {
        id: createId("file"),
        name: file.name,
        type: file.type || "application/octet-stream",
        size: file.size,
        dataUrl,
        createdAt: Date.now(),
      };
      latest = await addStagedUploadFile(nextFile);
    }

    setStagedFiles(latest);
    onFilesChange?.(latest);
    if (errors.length > 0) {
      setStatus(errors.join(" "));
    } else {
      setStatus(
        latest.length === 1
          ? `Staged ${latest[0].name}.`
          : `Staged ${latest.length} files.`,
      );
    }
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  }

  async function handleRemove(fileId: string) {
    const next = await removeStagedUploadFile(fileId);
    setStagedFiles(next);
    onFilesChange?.(next);
    setStatus(next.length === 0 ? "Cleared staged files." : undefined);
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  }

  return (
    <div className="file-inline" aria-label="File upload staging">
      <input
        ref={inputRef}
        className="file-input-hidden"
        type="file"
        multiple
        disabled={disabled}
        onChange={(event) => void handleChooseFiles(event.target.files)}
      />

      <button
        type="button"
        className={`icon-button plus-file-button ${displayedFiles.length > 0 ? "has-file" : ""}`}
        title={
          displayedFiles.length > 0
            ? `${displayedFiles.length} file${displayedFiles.length === 1 ? "" : "s"} staged — click to add more`
            : "Stage files for upload"
        }
        aria-label={
          displayedFiles.length > 0
            ? `${displayedFiles.length} staged files, add another file`
            : "Stage files for upload"
        }
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        <Paperclip aria-hidden="true" />
        {displayedFiles.length > 0 ? (
          <span className="file-count-badge">{displayedFiles.length}</span>
        ) : null}
      </button>

      {!hideChips && displayedFiles.length > 0 ? (
        <div className="staged-file-chips">
          {displayedFiles.map((file) => (
            <span
              key={file.id}
              className="file-chip"
              title={`${file.name} · ${formatFileSize(file.size)}`}
            >
              <span className="file-chip-name">{file.name}</span>
              <button
                type="button"
                className="file-chip-remove"
                title={`Remove ${file.name}`}
                aria-label={`Remove ${file.name}`}
                disabled={disabled}
                onClick={() => void handleRemove(file.id)}
              >
                <X aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {status ? <span className="file-inline-status sr-only" role="status">{status}</span> : null}
    </div>
  );
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not read file."));
    reader.readAsDataURL(file);
  });
}
