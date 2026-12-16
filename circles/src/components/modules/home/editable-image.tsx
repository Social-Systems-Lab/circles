"use client";

import React, { useState } from "react";
import Image from "next/image";
import { FaCamera } from "react-icons/fa";
import { updateCircleField } from "./actions";
import { useToast } from "@/components/ui/use-toast";
import { Circle } from "@/models/models";
import { useAtom } from "jotai";
import { imageGalleryAtom } from "@/lib/data/atoms";
import { shouldUnoptimizeCircleAvatar } from "@/lib/utils/circle-avatar-image";

type EditableImageProps = {
    id: string;
    src: string;
    alt: string;
    className?: string;
    width?: number;
    height?: number;
    fill?: boolean;
    circleId: string;
    setCircle?: React.Dispatch<React.SetStateAction<any>>;
    triggerGallery?: boolean;
    sizes?: string;
};

const EditableImage: React.FC<EditableImageProps> = ({
    id,
    src,
    alt,
    className,
    width,
    height,
    fill,
    circleId,
    setCircle,
    triggerGallery,
    sizes = "(max-width: 768px) 100px, 150px",
}) => {
    const [currentSrc, setCurrentSrc] = useState(src);
    const { toast } = useToast();

    const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (file) {
            const formData = new FormData();
            formData.append(id, file);

            const result = await updateCircleField(circleId, formData).catch(() => ({
                success: false as const,
                message: "The picture could not be uploaded. Select an image up to 10 MiB and try again.",
            }));
            if (result.success) {
                toast({ title: "Success", description: result.message });

                if (setCircle) {
                    let circle = result.circle;
                    if (circle) {
                        let field = circle[id as keyof Circle];
                        console.log("field", field);
                        setCircle((prevCircle: Circle) => {
                            return {
                                ...prevCircle,
                                [id]: field,
                            };
                        });
                        if (field?.url) {
                            setCurrentSrc(field?.url);
                        }
                    }
                } else {
                    // Update the image immediately
                    const reader = new FileReader();
                    reader.onloadend = () => {
                        let res = reader.result as string;
                        setCurrentSrc(res);
                    };
                    reader.readAsDataURL(file);
                }
            } else {
                toast({ title: "Error", description: result.message, variant: "destructive" });
            }
        }
    };

    const [, setImageGallery] = useAtom(imageGalleryAtom);

    const imageClick = () => {
        if (!triggerGallery) return;
        if (!currentSrc) return;
        // Set the gallery state with the full array and the starting index
        setImageGallery({
            images: [
                {
                    name: "Picture",
                    type: "image",
                    fileInfo: {
                        url: currentSrc,
                    },
                },
            ],
            initialIndex: 0,
        });
    };

    return (
        <div className="group relative h-full w-full">
            <Image
                src={currentSrc}
                alt={alt}
                className={className}
                width={width}
                height={height}
                fill={fill}
                sizes={sizes}
                unoptimized={shouldUnoptimizeCircleAvatar(currentSrc)}
                onClick={imageClick}
            />
            <label
                htmlFor={`imageUpload-${circleId}-${id}`}
                className="absolute bottom-2 right-2 hidden cursor-pointer text-white group-hover:block"
            >
                <div className="flex h-[28px] w-[28px] items-center justify-center rounded-full bg-[#252525]">
                    <FaCamera className="h-4 w-4" />
                </div>
            </label>
            <input
                id={`imageUpload-${circleId}-${id}`}
                type="file"
                accept="image/*"
                onChange={handleFileChange}
                className="hidden"
            />
        </div>
    );
};

export default EditableImage;
